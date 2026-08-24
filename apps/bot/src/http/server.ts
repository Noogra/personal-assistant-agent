// The dashboard HTTP server — health check, token-gated JSON API, and the
// built PWA bundle as static files. Runs inside the bot process (one Fly
// machine, one deploy); Fly's health check hits /healthz, so that route
// must never depend on Sheets or WhatsApp being up.

import { fileURLToPath } from 'node:url';
import { dirname, relative, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { serve, type ServerType } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import type { Env } from '../env.js';
import type { Logger } from '../log/logger.js';
import type { FinanceService } from '../finance-service.js';
import { bearerAuth } from './auth.js';
import { makeApi } from './api.js';

export function startHttpServer(opts: {
  env: Env;
  log: Logger;
  finance: FinanceService | null;
}): ServerType {
  const { env, log, finance } = opts;
  const app = new Hono();

  app.get('/healthz', (c) => c.json({ ok: true }));

  app.use('/api/*', bearerAuth(env.DASHBOARD_TOKEN));
  app.route('/api', makeApi({ finance, log }));

  // Static PWA bundle. serveStatic wants a cwd-relative root; the dist dir
  // is located relative to this file so it works from any cwd.
  const here = dirname(fileURLToPath(import.meta.url));
  const distDir = env.DASHBOARD_DIST_DIR ?? resolve(here, '../../../web/dist');
  if (existsSync(distDir)) {
    const root = relative(process.cwd(), distDir);
    app.use('*', serveStatic({ root }));
    // SPA fallback: any other GET renders the app shell.
    app.get('*', serveStatic({ root, rewriteRequestPath: () => '/index.html' }));
  } else {
    log.warn({ distDir }, 'Dashboard bundle not found — API only. Build apps/web to serve the PWA.');
    app.get('*', (c) => c.json({ error: 'no_dashboard_bundle', hint: 'pnpm --filter @personal-assistant/web build' }, 404));
  }

  const server = serve({ fetch: app.fetch, port: env.PORT, hostname: '0.0.0.0' }, (info) => {
    log.info({ port: info.port, dashboard: !!env.DASHBOARD_TOKEN }, 'HTTP server listening.');
  });
  return server;
}
