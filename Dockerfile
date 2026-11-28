# =========================
# Build Stage
# =========================
FROM node:22-bookworm-slim AS build

WORKDIR /app

ENV NODE_ENV=development

# The deploy server's link to the npm registry drops connections now and then
# (ECONNRESET). Retry each download more times and wait longer before giving up.
ENV npm_config_fetch_retries=6 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 \
    npm_config_fetch_timeout=600000

# Copy dependency files first for better Docker cache
COPY package.json package-lock.json ./

# Install dependencies from package.json — the only place packages are downloaded.
# npm install is used here because the committed lockfile is currently out of sync.
# --include=dev keeps tsup/prisma available during the build stage.
# The cache mount keeps downloaded packages between builds, so a retry or the
# next deploy only fetches what changed.
# npm silently skips an optional package whose download fails, which leaves out
# the platform binaries the build needs (rollup/esbuild) and gets cached as a
# "successful" layer. So check they load, retry the install if not, and fail
# the step rather than cache a broken node_modules.
RUN --mount=type=cache,target=/root/.npm \
    for attempt in 1 2 3; do \
      npm install --include=dev --no-audit --no-fund \
        && node -e "require('rollup'); require('esbuild').transformSync('')" \
        && exit 0; \
      echo "npm install incomplete (attempt $attempt), retrying"; sleep 15; \
    done; \
    exit 1

# Copy build/config files
COPY tsconfig.json vitest.config.ts prisma.config.ts ./

# Copy Prisma schema
COPY prisma ./prisma

# Copy source
COPY src ./src

# Generate Prisma Client.
# Prisma 7 loads prisma.config.ts, which requires DATABASE_URL even though generate does not connect.
RUN DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" npm run prisma:generate

# Build API + Worker
RUN npm run build

# Keep only production dependencies for the runtime image (no new downloads).
RUN npm prune --omit=dev --no-audit --no-fund


# =========================
# Production Runtime Stage
# =========================
FROM node:22-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8000

# dumb-init handles shutdown signals. curl is required by Coolify healthchecks.
RUN apt-get update \
    && apt-get install -y --no-install-recommends dumb-init curl \
    && rm -rf /var/lib/apt/lists/*

# Production dependencies, pruned in the build stage: nothing is downloaded twice.
COPY package.json package-lock.json ./
COPY --from=build /app/node_modules ./node_modules

# Copy compiled application
COPY --from=build /app/dist ./dist

# Run as non-root user
USER node

EXPOSE 8000

# Same probe for API (PORT 8000) and worker (PORT 8000 in production, 8001 locally).
HEALTHCHECK \
    --interval=30s \
    --timeout=5s \
    --start-period=20s \
    --retries=5 \
    CMD curl -fsS http://127.0.0.1:8000/api/v1/health/live || curl -fsS http://127.0.0.1:8001/api/v1/health/live || exit 1

ENTRYPOINT ["dumb-init", "--"]

CMD ["node", "dist/server.js"]