// Gmail backend for email features. Like Tasks, Gmail has no service-account
// sharing on consumer accounts, so the bot acts as the user via OAuth
// (client id + secret + a refresh token minted with
// scripts/get-google-refresh-token.ts gmail). Scopes: gmail.modify (read,
// organize, send — no permanent delete) + gmail.settings.basic (filters).

import { UserRefreshClient } from 'google-auth-library';
import type { Env } from './env.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
// Bodies are for the agent to summarize, not to relay verbatim — cap them so
// a newsletter can't blow up the context.
const BODY_CHAR_CAP = 4000;

export interface GmailMessageMeta {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  dateIso: string;
  snippet: string;
  unread: boolean;
  labelIds: string[];
}

export interface GmailAttachment {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface GmailMessageFull extends GmailMessageMeta {
  bodyText: string;
  attachments: GmailAttachment[];
  // The RFC 822 Message-ID header — needed to thread a reply.
  rfcMessageId: string | null;
}

export interface GmailLabel {
  id: string;
  name: string;
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  bodyText: string;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
}

// ---- Wire types (subset of the Gmail API's message resource) ----

interface WirePayloadBody {
  data?: string;
  attachmentId?: string;
  size?: number;
}

export interface WirePayload {
  mimeType?: string;
  filename?: string;
  headers?: { name?: string; value?: string }[];
  body?: WirePayloadBody;
  parts?: WirePayload[];
}

interface WireMessage {
  id?: string;
  threadId?: string;
  snippet?: string;
  labelIds?: string[];
  payload?: WirePayload;
}

// ---- Pure helpers (exported for tests) ----

// Gmail message ids are lowercase hex, 16 chars in practice. The check
// exists because the agent has been observed passing a subject line, an
// email address or an invented slug here — the API's reply to that is
// "Invalid id value", which teaches it nothing, so it guesses again.
// Rejecting the obvious non-ids up front lets the tool answer with a hint
// instead. Deliberately permissive on length: a valid id must never be
// refused, and only shape-impossible values are caught.
export function isGmailMessageId(value: string): boolean {
  return /^[0-9a-f]{10,}$/i.test(value.trim());
}

export function decodeBase64Url(data: string): string {
  return Buffer.from(data, 'base64url').toString('utf8');
}

// Crude HTML→text for summarization: drop tags, decode common entities.
export function stripHtml(html: string): string {
  return html
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Walk the MIME tree: prefer text/plain, fall back to stripped text/html,
// collect named parts as attachments. attachmentId leaves have no inline
// data — they're listed, never fetched.
export function extractBody(payload: WirePayload | undefined): {
  text: string;
  attachments: GmailAttachment[];
} {
  let plain = '';
  let html = '';
  const attachments: GmailAttachment[] = [];

  const walk = (part: WirePayload | undefined): void => {
    if (!part) return;
    const mime = part.mimeType ?? '';
    if (part.filename && (part.body?.attachmentId || part.body?.size)) {
      attachments.push({
        filename: part.filename,
        mimeType: mime,
        sizeBytes: part.body?.size ?? 0,
      });
      return;
    }
    if (part.body?.data) {
      if (mime.startsWith('text/plain') && !plain) plain = decodeBase64Url(part.body.data);
      else if (mime.startsWith('text/html') && !html) html = decodeBase64Url(part.body.data);
      return;
    }
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);

  const text = (plain || stripHtml(html)).slice(0, BODY_CHAR_CAP);
  return { text, attachments };
}

// RFC 2047 encoded-word — Gmail headers must be ASCII, so Hebrew subjects
// (and display names) are wrapped as =?UTF-8?B?...?=.
export function encodeHeaderWord(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

// Build the base64url-encoded RFC 822 message for POST /messages/send.
export function buildRawMessage(msg: OutgoingEmail): string {
  const lines = [
    `To: ${msg.to}`,
    `Subject: ${encodeHeaderWord(msg.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  if (msg.inReplyTo) lines.push(`In-Reply-To: ${msg.inReplyTo}`);
  if (msg.references) lines.push(`References: ${msg.references}`);
  const body = Buffer.from(msg.bodyText, 'utf8').toString('base64');
  const raw = `${lines.join('\r\n')}\r\n\r\n${body}`;
  return Buffer.from(raw, 'utf8').toString('base64url');
}

function header(payload: WirePayload | undefined, name: string): string {
  return (
    payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? ''
  );
}

function toMeta(m: WireMessage): GmailMessageMeta {
  const date = header(m.payload, 'Date');
  const parsed = date ? new Date(date) : null;
  return {
    id: m.id ?? '',
    threadId: m.threadId ?? '',
    from: header(m.payload, 'From'),
    to: header(m.payload, 'To'),
    subject: header(m.payload, 'Subject'),
    dateIso: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : date,
    snippet: m.snippet ?? '',
    unread: (m.labelIds ?? []).includes('UNREAD'),
    labelIds: m.labelIds ?? [],
  };
}

export class GoogleGmail {
  private readonly client: UserRefreshClient;

  constructor(opts: { clientId: string; clientSecret: string; refreshToken: string }) {
    this.client = new UserRefreshClient(opts.clientId, opts.clientSecret, opts.refreshToken);
  }

  // Gmail search syntax (is:unread, from:, subject:, newer_than:2d, …).
  // Ids only — one request. Callers that will discard most of the results
  // (the scheduler's poll drops everything already alerted on) should filter
  // here and hydrate only what survives, rather than fetching metadata for
  // messages they are about to throw away.
  async searchIds(query: string, maxResults = 10): Promise<string[]> {
    const res = await this.client.request<{ messages?: { id?: string }[] }>({
      url: `${API}/messages?q=${encodeURIComponent(query)}&maxResults=${maxResults}`,
    });
    return (res.data.messages ?? []).map((m) => m.id).filter((id): id is string => !!id);
  }

  // Hydrate ids into metadata. One request per id — Gmail has no metadata
  // batch endpoint — but issued concurrently rather than in series. Callers
  // keep these lists small (≤10 for the tool, ≤8 for the poll), so this stays
  // well inside the per-user rate limit.
  async getMetadata(ids: string[]): Promise<GmailMessageMeta[]> {
    return Promise.all(
      ids.map(async (id) => {
        const msg = await this.client.request<WireMessage>({
          url: `${API}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
        });
        return toMeta(msg.data);
      }),
    );
  }

  async search(query: string, maxResults = 10): Promise<GmailMessageMeta[]> {
    return this.getMetadata(await this.searchIds(query, maxResults));
  }

  async getMessage(id: string): Promise<GmailMessageFull> {
    const res = await this.client.request<WireMessage>({
      url: `${API}/messages/${encodeURIComponent(id)}?format=full`,
    });
    const meta = toMeta(res.data);
    const { text, attachments } = extractBody(res.data.payload);
    return {
      ...meta,
      bodyText: text,
      attachments,
      rfcMessageId: header(res.data.payload, 'Message-ID') || null,
    };
  }

  // ---- Labels ----

  async listLabels(): Promise<GmailLabel[]> {
    const res = await this.client.request<{
      labels?: { id?: string; name?: string; type?: string }[];
    }>({ url: `${API}/labels` });
    return (res.data.labels ?? [])
      .filter((l) => l.id && l.name && l.type !== 'system')
      .map((l) => ({ id: l.id!, name: l.name! }));
  }

  async createLabel(name: string): Promise<GmailLabel> {
    const res = await this.client.request<{ id?: string; name?: string }>({
      url: `${API}/labels`,
      method: 'POST',
      data: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
    });
    if (!res.data.id) throw new Error('Gmail did not return a label id.');
    return { id: res.data.id, name: res.data.name ?? name };
  }

  private labelCache: GmailLabel[] | null = null;

  // Find (case-insensitive) or create a user label by name.
  async ensureLabel(name: string): Promise<GmailLabel> {
    const wanted = name.trim().toLowerCase();
    this.labelCache ??= await this.listLabels();
    const existing = this.labelCache.find((l) => l.name.trim().toLowerCase() === wanted);
    if (existing) return existing;
    const created = await this.createLabel(name.trim());
    this.labelCache.push(created);
    return created;
  }

  async modifyMessages(
    ids: string[],
    patch: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<void> {
    if (!ids.length) return;
    await this.client.request({
      url: `${API}/messages/batchModify`,
      method: 'POST',
      data: { ids, addLabelIds: patch.addLabelIds ?? [], removeLabelIds: patch.removeLabelIds ?? [] },
    });
  }

  // ---- Filters (auto-sort future mail) ----

  async createFilter(f: {
    from?: string | undefined;
    subject?: string | undefined;
    query?: string | undefined;
    addLabelId: string;
    skipInbox: boolean;
  }): Promise<string> {
    const criteria: Record<string, string> = {};
    if (f.from) criteria.from = f.from;
    if (f.subject) criteria.subject = f.subject;
    if (f.query) criteria.query = f.query;
    const res = await this.client.request<{ id?: string }>({
      url: `${API}/settings/filters`,
      method: 'POST',
      data: {
        criteria,
        action: {
          addLabelIds: [f.addLabelId],
          removeLabelIds: f.skipInbox ? ['INBOX'] : [],
        },
      },
    });
    if (!res.data.id) throw new Error('Gmail did not return a filter id.');
    return res.data.id;
  }

  // ---- Send ----

  async sendMessage(msg: OutgoingEmail): Promise<{ id: string; threadId: string }> {
    const res = await this.client.request<{ id?: string; threadId?: string }>({
      url: `${API}/messages/send`,
      method: 'POST',
      data: { raw: buildRawMessage(msg), ...(msg.threadId ? { threadId: msg.threadId } : {}) },
    });
    if (!res.data.id) throw new Error('Gmail did not return a message id.');
    return { id: res.data.id, threadId: res.data.threadId ?? '' };
  }
}

// Null until the OAuth env vars are configured — email tools reply with a hint.
export function createGoogleGmail(env: Env): GoogleGmail | null {
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_GMAIL_REFRESH_TOKEN) {
    return null;
  }
  return new GoogleGmail({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    refreshToken: env.GOOGLE_GMAIL_REFRESH_TOKEN,
  });
}
