# Runs the bot with tsx directly (no build step) — the workspace packages
# point at TypeScript sources, so this is the simplest faithful runtime.
FROM node:22-slim

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

# Install deps first for layer caching.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/bot/package.json apps/bot/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile

# Then the source (see .dockerignore — no secrets, no local auth state).
COPY . .

# Dashboard PWA bundle — built in-image (.dockerignore excludes host dist);
# runs on the Fly builder, so the 512MB runtime VM only serves static files.
RUN pnpm --filter @personal-assistant/web build

WORKDIR /app/apps/bot
CMD ["node_modules/.bin/tsx", "src/index.ts"]
