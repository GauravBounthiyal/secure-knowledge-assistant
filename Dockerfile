# Debian-based image (glibc): ONNX Runtime, used by the cross-encoder reranker, has no musl/Alpine build.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# SQL migrations are applied explicitly by the `migrate` service (npm run migrate:up),
# never automatically at application startup.
COPY src/database/migrations ./src/database/migrations

# Downloaded reranker model files are cached here (mounted as a volume by docker-compose).
RUN mkdir -p /app/.cache/models && chown -R node:node /app/.cache
ENV RERANKER_CACHE_DIR=/app/.cache/models

USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/server.js"]
