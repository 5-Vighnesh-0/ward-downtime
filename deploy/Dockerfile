# Ward server and web images (design.md §11.1). Build from the repo root:
#   docker compose build      (targets: server, web)
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS base
RUN corepack enable
WORKDIR /src
COPY . .

# Server: production deps only. The workspace stays as is, because Node runs the TypeScript sources directly
# and will not strip types inside node_modules, so @wdb/shared must stay a symlink to packages/shared.
FROM base AS server-build
RUN pnpm install --frozen-lockfile --prod --filter @wdb/server...

FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS server
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
# Patched Debian packages: the pinned base image lags behind security fixes (Trivy HIGH, e.g. linux-pam, glibc, zlib).
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
# The server never runs npm, npx or corepack; removing them drops the base image's npm CVEs from the runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# The backup service writes here as `node`; a new named volume takes this ownership.
RUN mkdir /backups && chown node:node /backups
COPY --from=server-build /src/node_modules /app/node_modules
COPY --from=server-build /src/packages/shared /app/packages/shared
COPY --from=server-build /src/apps/server /app/apps/server
WORKDIR /app/apps/server
USER node
EXPOSE 3000
CMD ["node", "src/main.ts"]

FROM base AS web-build
RUN pnpm install --frozen-lockfile --filter @wdb/web... && pnpm --filter @wdb/web build

# Caddy 2.11.9 rebuilt from source (owner approved 2026-12-21): the release binary carries HIGH findings in Go 1.27.3,
# golang.org/x/net and klauspost/compress that no Caddy release fixes yet. Same Caddy version and modules, built with
# Go 1.27.5 and the patched libraries. Drop this stage and use the release binary once a Caddy release includes the fixes.
FROM caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS caddy-build
RUN xcaddy build v2.11.9 --output /caddy \
    --replace golang.org/x/net=golang.org/x/net@v0.64.0 \
    --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2

# Caddy serves the built app and proxies /api to the server (SEC-1 to SEC-3).
# Exception to the 14-day release-age rule (owner approved 2026-11-12): 2.11.9 (released 2026-11-05) fixes Go stdlib,
# x/net and go-jose HIGH findings present in 2.11.7.
FROM caddy:2.11.9-alpine@sha256:0bbb055bda6793c999bde78b1b5ce3e89f829fb031af2cf50056ea1246559fee AS web
# Patched Alpine packages (brotli, curl, busybox, openssl), and no curl at all: nothing here needs it.
RUN apk upgrade --no-cache && apk del --no-cache curl
COPY --from=caddy-build /caddy /usr/bin/caddy
COPY --from=web-build /src/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
