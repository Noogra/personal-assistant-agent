// Helpers to convert between Baileys JIDs and E.164 phone numbers.
//
// Examples:
//   "972501234567@s.whatsapp.net" → "+972501234567"
//   "1234567890-1234567890@g.us"  → group JID, no phone

const INDIVIDUAL_SUFFIX = '@s.whatsapp.net';
const GROUP_SUFFIX = '@g.us';
const LID_SUFFIX = '@lid';

export function isGroupJid(jid: string | undefined | null): boolean {
  return !!jid && jid.endsWith(GROUP_SUFFIX);
}

export function isIndividualJid(jid: string | undefined | null): boolean {
  return !!jid && jid.endsWith(INDIVIDUAL_SUFFIX);
}

// True for a 1-on-1 chat JID — phone-based (@s.whatsapp.net) or LID-based (@lid).
// Excludes groups (@g.us), status broadcasts, and newsletters.
export function isDirectChatJid(jid: string | undefined | null): boolean {
  return !!jid && (jid.endsWith(INDIVIDUAL_SUFFIX) || jid.endsWith(LID_SUFFIX));
}

// Extract E.164 phone (with leading "+") from an individual JID. Returns null if not individual.
export function jidToE164(jid: string | undefined | null): string | null {
  if (!jid || !jid.endsWith(INDIVIDUAL_SUFFIX)) return null;
  const digits = jid.slice(0, -INDIVIDUAL_SUFFIX.length).split(':')[0]; // strip device suffix
  if (!digits || !/^\d+$/.test(digits)) return null;
  return `+${digits}`;
}

export function e164ToIndividualJid(phone: string): string {
  const digits = phone.replace(/^\+/, '');
  return `${digits}${INDIVIDUAL_SUFFIX}`;
}
