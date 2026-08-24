import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  type WASocket,
  type proto,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import type { Logger } from '../log/logger.js';

export interface WhatsAppDeps {
  authDir: string;
  log: Logger;
}

export type MessageHandler = (sock: WASocket, message: proto.IWebMessageInfo) => Promise<void>;

// Reconnect backoff: 2s → 4s → 8s → … capped at 60s. Reset on a successful open.
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_CAP_MS = 60_000;
let reconnectAttempts = 0;
// Only one pending reconnect at a time, so a close event that arrives while an
// attempt is already queued doesn't fan out into parallel sockets.
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

// Watchdog: if we go this long with no live socket, the reconnect chain is
// wedged in a way we can't recover in-process — exit so Fly restarts us clean.
// A silent, socket-less process is the worst failure mode: Fly's restart policy
// never fires (we never exited) and the scheduler skips every tick, so the bot
// looks alive while answering nothing.
const NO_SOCKET_EXIT_MS = 10 * 60_000;
const WATCHDOG_INTERVAL_MS = 60_000;
let lastOpenAt = Date.now();
let watchdogStarted = false;

// Cache of recently-sent message contents, keyed by message id. When the
// recipient fails to decrypt (WhatsApp shows "Waiting for this message"), it
// sends a retry request and Baileys re-encrypts from this cache via
// getMessage. Without it, retries fail and the message stays stuck forever.
const SENT_CACHE_MAX = 300;
const sentMessages = new Map<string, proto.IMessage>();
function cacheSentMessage(id: string | null | undefined, message: proto.IMessage | null | undefined): void {
  if (!id || !message) return;
  sentMessages.set(id, message);
  if (sentMessages.size > SENT_CACHE_MAX) {
    const oldest = sentMessages.keys().next().value;
    if (oldest) sentMessages.delete(oldest);
  }
}

// The currently-live WhatsApp socket, exposed for background tasks that need
// to send messages outside a request/response cycle (e.g. a future morning
// digest). Null while disconnected; set on each successful 'open', cleared on
// 'close'. Survives reconnects because connection.update fires per socket.
let currentSocket: WASocket | null = null;

export function getCurrentSocket(): WASocket | null {
  return currentSocket;
}

// Queue the next reconnect attempt. Critically, a failed attempt re-queues
// itself: the previous version only logged the error, so a single transient
// throw (a DNS blip in fetchLatestBaileysVersion, say) permanently ended the
// reconnect chain and left the process alive with no socket.
function scheduleReconnect(deps: WhatsAppDeps, onMessage: MessageHandler): void {
  if (reconnectTimer) return;
  const { log } = deps;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_CAP_MS);
  reconnectAttempts++;
  log.info({ delayMs: delay, attempt: reconnectAttempts }, 'Reconnecting after backoff…');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp(deps, onMessage).catch((err) => {
      log.error({ err }, 'Reconnect attempt failed — retrying.');
      scheduleReconnect(deps, onMessage);
    });
  }, delay);
}

// Last-resort recovery for any wedge the reconnect chain can't clear itself.
function startWatchdog(deps: WhatsAppDeps): void {
  if (watchdogStarted) return;
  watchdogStarted = true;
  const { log } = deps;
  const timer = setInterval(() => {
    if (currentSocket) return;
    const downMs = Date.now() - lastOpenAt;
    if (downMs < NO_SOCKET_EXIT_MS) return;
    log.error({ downMs }, 'No WhatsApp socket past the watchdog limit — exiting for a clean restart.');
    process.exit(1);
  }, WATCHDOG_INTERVAL_MS);
  timer.unref?.();
}

export async function startWhatsApp(
  deps: WhatsAppDeps,
  onMessage: MessageHandler,
): Promise<WASocket> {
  const { authDir, log } = deps;
  startWatchdog(deps);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  // Fetch the current WhatsApp Web protocol version so we don't get 405'd by
  // a stale hardcoded version baked into Baileys.
  const { version, isLatest } = await fetchLatestBaileysVersion();
  log.info({ version, isLatest }, 'Using WhatsApp Web version.');

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false, // we render QR ourselves to control formatting
    logger: log.child({ module: 'baileys' }) as never,
    browser: ['PersonalAssistant', 'Chrome', '1.0'],
    markOnlineOnConnect: false, // don't broadcast presence — bot isn't a "user".
    syncFullHistory: false, // we don't need historical messages.
    // Serve decryption-retry requests from the sent-message cache.
    getMessage: async (key) => sentMessages.get(key.id ?? '') ?? undefined,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      log.info('Scan this QR with the bot phone (WhatsApp → Linked Devices → Link a Device):');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      reconnectAttempts = 0;
      lastOpenAt = Date.now();
      currentSocket = sock;
      log.info({ phone: sock.user?.id }, 'WhatsApp connected.');
    }
    if (connection === 'close') {
      const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      // Only clear if this is still the active socket — a reconnect may have
      // already swapped in a new one before the old socket's close event fires.
      if (currentSocket === sock) currentSocket = null;
      log.warn({ code, loggedOut }, 'WhatsApp connection closed.');
      if (!loggedOut) {
        scheduleReconnect(deps, onMessage);
      } else {
        // Re-linking needs a human to scan a QR, so we can't self-heal here.
        // Exit anyway: a restart surfaces a fresh QR in the logs, where a
        // silent live process would just sit here forever.
        log.error('Logged out — auth invalidated. Delete the auth dir and re-scan QR.');
        setTimeout(() => process.exit(1), 5_000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      try {
        if (m.key.fromMe) {
          // Our own outbound messages (any upsert type) — cache for retries.
          cacheSentMessage(m.key.id, m.message ?? undefined);
          continue;
        }
        if (type !== 'notify') continue;
        if (!m.message) continue;
        await onMessage(sock, m);
      } catch (err) {
        log.error({ err, messageKey: m.key }, 'Message handler threw.');
      }
    }
  });

  return sock;
}

// Extract user-readable text from a Baileys message envelope, handling the
// common message types we care about (conversation, extended text, captions).
export function extractText(message: proto.IWebMessageInfo): string | null {
  const m = message.message;
  if (!m) return null;
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    null
  );
}

// A shared WhatsApp location pin, rendered as text the agent can act on —
// places_search accepts "lat,lon" directly, so a pin followed by "תמצא בר
// קרוב" searches around exactly where the user stands. Returns null when the
// message isn't a location (or the pin is malformed).
export function extractLocationText(message: proto.IWebMessageInfo): string | null {
  const m = message.message;
  const pin = m?.locationMessage ?? m?.liveLocationMessage ?? null;
  const lat = pin?.degreesLatitude;
  const lon = pin?.degreesLongitude;
  if (lat == null || lon == null) return null;
  const labelBits = [m?.locationMessage?.name, m?.locationMessage?.address].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  );
  const label = labelBits.length > 0 ? ` — ${labelBits.join(', ')}` : '';
  return `[המשתמש שיתף מיקום: ${lat.toFixed(5)}, ${lon.toFixed(5)}${label}]`;
}
