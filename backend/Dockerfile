# syntax=docker/dockerfile:1

# =========================================================
# Printing Press backend (Node.js + Express + Socket.IO)
#
# Stages:
#   base         Node 24 on Alpine, the shared non-root user and working directory
#   deps         production dependencies only, from the lock file (used by the final image)
#   development  all dependencies + nodemon, for hot reload:  docker build --target development .
#   production   default target: slim image that runs `node src/server.js` as a non-root user
# =========================================================

FROM node:24-alpine AS base
RUN addgroup -g 1001 -S nodejs && adduser -S -G nodejs -u 1001 nodejs
WORKDIR /app


# ---------- deps: production dependencies, reproducible from package-lock.json ----------
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force


# ---------- development: everything, with nodemon for hot reload ----------
FROM base AS development
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci
COPY --chown=nodejs:nodejs . .
USER nodejs
EXPOSE 5014
CMD ["npm", "run", "dev"]


# ---------- production: the image that is deployed ----------
FROM base AS production
ENV NODE_ENV=production

# curl is used by the compose healthcheck
RUN apk add --no-cache curl

# Dependencies come from the deps stage. Code is copied read-only (owned by root) so the app cannot change it at runtime.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Runtime state the app writes (print config, legacy imports). Mount a volume here to keep it across container rebuilds.
RUN mkdir -p /app/data && chown nodejs:nodejs /app/data
VOLUME ["/app/data"]

USER nodejs
EXPOSE 5014

# Checks the API over HTTP. start_period gives the server time to connect to MongoDB before failures count.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://localhost:${PORT:-5014}/api/health" || exit 1

CMD ["node", "src/server.js"]
