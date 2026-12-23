# Node runs the TypeScript sources directly, so there is no build step and stack traces point at real lines.
FROM node:24-alpine AS node-app
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY migrations ./migrations
COPY scripts ./scripts
COPY src ./src
COPY web ./web

USER node
EXPOSE 3000
# Free hosts may have no pre-deploy step. Run pending migrations before listening.
CMD ["node", "src/server.ts", "--migrate"]

# Alternative runtime for small CPU quotas. The same locked dependencies and
# application source serve every endpoint in a single process.
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS direct
WORKDIR /app
ENV NODE_ENV=production
COPY --from=node-app /app /app
USER bun
EXPOSE 3000
CMD ["bun", "src/server.ts", "--migrate"]

# Keep the standard image and command-line tools on Node.
FROM node-app AS default
