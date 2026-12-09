# syntax=docker/dockerfile:1
# Production images for every service, one target each:
#   docker build --target api|worker|gateway|web -t pcs/<name> .
# compose.prod.yml builds all four. The node apps run as the unprivileged "node" user.

ARG NODE_IMAGE=node:24.23.0-alpine3.25
ARG CADDY_IMAGE=caddy:2.11.9-alpine

# ---------- Workspace manifests only, so npm layers are cached until a manifest changes ----------
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/payments/package.json packages/payments/

# ---------- Build everything: tsup bundles @pcs/* into each service; Vite builds the web app ----------
FROM manifests AS build
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY . .
# The browser tokenizes cards at the gateway through the proxy on the same origin (see deploy/Caddyfile).
ARG VITE_GATEWAY_URL=/gateway
ENV VITE_USE_MOCKS=false \
    VITE_GATEWAY_URL=${VITE_GATEWAY_URL}
RUN npm run build

# ---------- Production dependencies, one set per service ----------
FROM manifests AS api-deps
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --workspace @pcs/api && mkdir -p apps/api/node_modules

FROM manifests AS worker-deps
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --workspace @pcs/worker && mkdir -p apps/worker/node_modules

FROM manifests AS gateway-deps
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --workspace @pcs/gateway && mkdir -p apps/gateway/node_modules

# ---------- Runtime base ----------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app

# ---------- API (also runs migrations and the seed script; see compose.prod.yml) ----------
FROM runtime AS api
COPY --from=api-deps /app/node_modules ./node_modules
COPY --from=api-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY apps/api/package.json apps/api/
COPY apps/api/migrations apps/api/migrations
COPY --from=build /app/apps/api/dist apps/api/dist
WORKDIR /app/apps/api
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]

# ---------- Charge worker and reconciler ----------
FROM runtime AS worker
COPY --from=worker-deps /app/node_modules ./node_modules
COPY --from=worker-deps /app/apps/worker/node_modules ./apps/worker/node_modules
COPY apps/worker/package.json apps/worker/
COPY --from=build /app/apps/worker/dist apps/worker/dist
WORKDIR /app/apps/worker
USER node
CMD ["node", "dist/index.js"]

# ---------- Simulated card gateway ----------
FROM runtime AS gateway
COPY --from=gateway-deps /app/node_modules ./node_modules
COPY --from=gateway-deps /app/apps/gateway/node_modules ./apps/gateway/node_modules
COPY apps/gateway/package.json apps/gateway/
COPY --from=build /app/apps/gateway/dist apps/gateway/dist
WORKDIR /app/apps/gateway
USER node
EXPOSE 4100
CMD ["node", "dist/index.js"]

# ---------- Web: static files and the reverse proxy in front of everything, with automatic HTTPS ----------
FROM ${CADDY_IMAGE} AS web
RUN addgroup -S caddy && adduser -S -G caddy -H caddy \
    && chown -R caddy:caddy /data /config
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv
USER caddy
EXPOSE 80 443 443/udp
