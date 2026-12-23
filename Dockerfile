# Node runs the TypeScript sources directly, so there is no build step and stack traces point at real lines.
FROM node:24-alpine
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
# node is process 1 here, so it receives SIGTERM and can finish what it is doing.
CMD ["node", "src/server.ts"]
