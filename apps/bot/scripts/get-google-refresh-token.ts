// One-time OAuth flow: prints a Google consent URL, waits for the redirect on
// localhost, and prints the refresh token to store in the matching env var.
//
// Usage:
//   GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET=... \
//     node_modules/.bin/tsx scripts/get-google-refresh-token.ts [service...]
//
// Services: "tasks" (default) → GOOGLE_TASKS_REFRESH_TOKEN,
//           "gmail"    → GOOGLE_GMAIL_REFRESH_TOKEN,
//           "contacts" → GOOGLE_CONTACTS_REFRESH_TOKEN,
//           "calendar" → GOOGLE_CALENDAR_REFRESH_TOKEN (guest invitations
//                        only; the calendar itself uses the service account).
// Multiple services mint one combined-scope token that works in every one of
// those vars — minting all four at once is the usual move.
// Anything else is treated as a raw scope URL.

import http from 'node:http';
import { OAuth2Client } from 'google-auth-library';

const SERVICE_SCOPES: Record<string, string[]> = {
  tasks: ['https://www.googleapis.com/auth/tasks'],
  gmail: [
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.settings.basic',
  ],
  contacts: ['https://www.googleapis.com/auth/contacts.readonly'],
  calendar: ['https://www.googleapis.com/auth/calendar.events'],
};
const SERVICE_ENV_VAR: Record<string, string> = {
  tasks: 'GOOGLE_TASKS_REFRESH_TOKEN',
  gmail: 'GOOGLE_GMAIL_REFRESH_TOKEN',
  contacts: 'GOOGLE_CONTACTS_REFRESH_TOKEN',
  calendar: 'GOOGLE_CALENDAR_REFRESH_TOKEN',
};

const services = process.argv.slice(2).length ? process.argv.slice(2) : ['tasks'];
const scopes = services.flatMap((s) => SERVICE_SCOPES[s] ?? [s]);
const envVars = services.map((s) => SERVICE_ENV_VAR[s]).filter(Boolean);

const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET first.');
  process.exit(1);
}

const PORT = 8976;
const client = new OAuth2Client(clientId, clientSecret, `http://localhost:${PORT}`);

const url = client.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent', // force a refresh token even if previously consented
  scope: scopes,
});

console.log('\nRequesting scopes:\n  %s\n', scopes.join('\n  '));
console.log('Open this URL in your browser and approve access:\n');
console.log(url);
console.log('\nWaiting for the redirect on http://localhost:%d …', PORT);

http
  .createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', `http://localhost:${PORT}`);
      const code = u.searchParams.get('code');
      if (!code) {
        res.writeHead(404).end();
        return;
      }
      const { tokens } = await client.getToken(code);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Done — you can close this tab and return to the terminal.');
      console.log('\nREFRESH_TOKEN:', tokens.refresh_token);
      if (envVars.length) console.log('\nStore it in: %s', envVars.join(' and '));
      process.exit(0);
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  })
  .listen(PORT);
