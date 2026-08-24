// Google People API — read-only lookup of the user's own contacts, so
// "תשלח מייל לאמא" can resolve to a real address instead of asking for it
// every time. The agent is forbidden from inventing addresses, which without
// this means it must always ask.
//
// Like Tasks and Gmail, contacts can't be reached with the service account —
// there is nothing to share a contact list with — so this acts as the user
// via OAuth (client id + secret + a refresh token minted once with
// scripts/get-google-refresh-token.ts contacts).

import { UserRefreshClient } from 'google-auth-library';
import type { Env } from './env.js';

const API = 'https://people.googleapis.com/v1';
const READ_MASK = 'names,emailAddresses,phoneNumbers';
const RESULTS_CAP = 10;

export interface Contact {
  name: string;
  emails: string[];
  phones: string[];
}

interface WirePerson {
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
  phoneNumbers?: { value?: string; canonicalForm?: string }[];
}

export function toContact(p: WirePerson): Contact {
  return {
    name: p.names?.[0]?.displayName ?? '(ללא שם)',
    emails: (p.emailAddresses ?? []).map((e) => e.value).filter((v): v is string => !!v),
    phones: (p.phoneNumbers ?? [])
      .map((n) => n.canonicalForm ?? n.value)
      .filter((v): v is string => !!v),
  };
}

// Merge the two result sets, dropping anyone already matched by the first —
// searchContacts and otherContacts.search overlap for people who are both a
// saved contact and someone the user has emailed.
export function mergeContacts(primary: Contact[], secondary: Contact[]): Contact[] {
  const seen = new Set(primary.flatMap((c) => c.emails.map((e) => e.toLowerCase())));
  const out = [...primary];
  for (const c of secondary) {
    if (c.emails.some((e) => seen.has(e.toLowerCase()))) continue;
    c.emails.forEach((e) => seen.add(e.toLowerCase()));
    out.push(c);
  }
  return out;
}

export class GoogleContacts {
  private readonly client: UserRefreshClient;
  // The People API keeps a per-session search index that a first "warmup"
  // request builds; querying before it exists returns nothing at all. Google
  // documents this explicitly — one empty-query call per process is enough.
  private warmed = false;

  constructor(opts: { clientId: string; clientSecret: string; refreshToken: string }) {
    this.client = new UserRefreshClient(opts.clientId, opts.clientSecret, opts.refreshToken);
  }

  private async warmup(): Promise<void> {
    if (this.warmed) return;
    await Promise.all([
      this.client
        .request({ url: `${API}/people:searchContacts?query=&readMask=${READ_MASK}` })
        .catch(() => undefined),
      this.client
        .request({ url: `${API}/otherContacts:search?query=&readMask=${READ_MASK}` })
        .catch(() => undefined),
    ]);
    this.warmed = true;
  }

  // Saved contacts first, then "other contacts" — people Google knows only
  // because the user has corresponded with them. The second set is where a
  // one-off address usually lives, and it is exactly what the agent needs.
  async search(query: string): Promise<Contact[]> {
    await this.warmup();
    const q = encodeURIComponent(query.trim());
    const [saved, others] = await Promise.all([
      this.client
        .request<{ results?: { person?: WirePerson }[] }>({
          url: `${API}/people:searchContacts?query=${q}&pageSize=${RESULTS_CAP}&readMask=${READ_MASK}`,
        })
        .then((r) => r.data.results ?? [])
        .catch(() => []),
      this.client
        .request<{ results?: { person?: WirePerson }[] }>({
          url: `${API}/otherContacts:search?query=${q}&pageSize=${RESULTS_CAP}&readMask=${READ_MASK}`,
        })
        .then((r) => r.data.results ?? [])
        .catch(() => []),
    ]);
    const map = (rs: { person?: WirePerson }[]) =>
      rs.map((r) => toContact(r.person ?? {})).filter((c) => c.emails.length > 0 || c.phones.length > 0);
    return mergeContacts(map(saved), map(others)).slice(0, RESULTS_CAP);
  }
}

// Null until the OAuth vars are configured — the tool replies with a hint.
export function createGoogleContacts(env: Env): GoogleContacts | null {
  if (
    !env.GOOGLE_OAUTH_CLIENT_ID ||
    !env.GOOGLE_OAUTH_CLIENT_SECRET ||
    !env.GOOGLE_CONTACTS_REFRESH_TOKEN
  ) {
    return null;
  }
  return new GoogleContacts({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    refreshToken: env.GOOGLE_CONTACTS_REFRESH_TOKEN,
  });
}
