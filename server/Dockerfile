FROM node:24-slim

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /data

ENV NODE_ENV=production
ENV PORT=8080
ENV DB_PATH=/data/intraservice-portal.db

EXPOSE 8080

CMD ["node", "src/server.js"]
