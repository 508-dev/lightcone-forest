# Lightcone Forest core image. Build: docker build -t lightcone-forest:local .
# Runs as the unprivileged `node` user; Node 22 runs the TypeScript sources directly (no build step).

# Stage 1: production dependencies only, exactly as the lockfile pins them.
FROM node:22-slim AS deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/core/package.json apps/core/
COPY packages/schema/package.json packages/schema/
COPY bridges/hn/package.json bridges/hn/
RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
      --filter "@lightcone-forest/core..." --filter "@lightcone-forest/hn-bridge..."

# Stage 2: the runtime. python3 (standard library only) runs the newsletter (IMAP) bridge and, as a
# separate container started with `lf-entrypoint inbound`, the inbound SMTP bridge for forwarding.
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app /app
COPY packages/schema/src packages/schema/src
COPY bridges/hn/src bridges/hn/src
COPY bridges/lfmail.py bridges/lfmail.py
COPY bridges/imap/bridge.py bridges/imap/bridge.py
COPY bridges/inbound/bridge.py bridges/inbound/bridge.py
COPY apps/core/src apps/core/src
COPY docker/entrypoint.sh /usr/local/bin/lf-entrypoint
# The core's state (newsletter bridge cursors) lives in /app/var: mount a volume there.
RUN chmod 0755 /usr/local/bin/lf-entrypoint \
 && mkdir -p /app/var/imap \
 && chown -R node:node /app/var
ENV NODE_ENV=production \
    LF_HOST=0.0.0.0 \
    LF_PORT=47801 \
    LF_ALLOW_NON_LOOPBACK=1 \
    LF_CONTAINER=1
USER node
EXPOSE 47801
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LF_PORT||47801)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["lf-entrypoint"]
