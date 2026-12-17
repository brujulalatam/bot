# The Lyzard worker: no HTTP server and no exposed port. It pulls jobs from the backend (BACKEND_URL).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    LYZARD_DATA_DIR=/app/data \
    HEARTBEAT_FILE=/tmp/lyzard-bot.heartbeat
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/data && chown node:node /app/data
USER node
# Healthy while the worker keeps reaching the backend (it touches HEARTBEAT_FILE every 15 s).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["node", "dist/healthcheck.js"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
