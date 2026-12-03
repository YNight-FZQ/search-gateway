FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS admin-build

WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/admin-web/package.json ./apps/admin-web/
RUN npm ci --workspace @search-gateway/admin-web --include=dev
COPY apps/admin-web ./apps/admin-web
COPY shared ./shared
RUN npm run build

FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV GATEWAY_DATA_DIR=/app/data
COPY package.json package-lock.json ./
COPY apps/admin-web/package.json ./apps/admin-web/
RUN npm ci --omit=dev --workspaces=false && npm cache clean --force
RUN install -d -m 0700 -o node -g node /app/data && install -m 0600 -o node -g node /dev/null /app/data/.keep
COPY apps/gateway ./apps/gateway
COPY shared ./shared
COPY --from=admin-build /app/apps/admin-web/dist ./apps/admin-web/dist
COPY LICENSE ./LICENSE
USER node
EXPOSE 8080
CMD ["node", "--experimental-sqlite", "apps/gateway/src/main.js"]
