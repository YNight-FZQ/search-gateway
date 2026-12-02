FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV GATEWAY_DATA_DIR=/app/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
RUN install -d -m 0700 -o node -g node /app/data && install -m 0600 -o node -g node /dev/null /app/data/.keep
COPY src ./src
COPY LICENSE ./LICENSE
USER node
EXPOSE 8080
CMD ["node", "--experimental-sqlite", "src/main.js"]
