FROM node:22-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./

RUN npm ci --omit=dev \
    && npm cache clean --force

COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

RUN mkdir -p /app/data \
    && chown -R node:node /app/data

USER node

EXPOSE 3105

CMD ["node", "src/server.js"]
