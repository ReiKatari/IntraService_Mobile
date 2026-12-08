#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "Создайте файл .env на основе .env.example и задайте DOMAIN и CERTBOT_EMAIL"
  exit 1
fi

set -a
. ./.env
set +a

DOMAIN="${DOMAIN:-app.lantaservice.com}"
EMAIL="${CERTBOT_EMAIL:-admin@lantaservice.com}"

echo "1. Подготовка директорий для Certbot..."
sudo mkdir -p /var/www/certbot /etc/letsencrypt

echo "2. Временный HTTP-конфиг для выпуска сертификата Let's Encrypt для ${DOMAIN}..."
sed -i "s|/etc/letsencrypt/live/[^/]*/|/etc/letsencrypt/live/${DOMAIN}/|g" nginx/nginx.conf
cp nginx/nginx.http-only.conf /tmp/intra-http-only.conf

docker run --rm -d --name intra-certbot-nginx \
  -p 80:80 \
  -v /var/www/certbot:/var/www/certbot:ro \
  -v /tmp/intra-http-only.conf:/etc/nginx/conf.d/default.conf:ro \
  nginx:1.27-alpine

trap 'docker rm -f intra-certbot-nginx >/dev/null 2>&1 || true' EXIT

docker run --rm \
  -v /etc/letsencrypt:/etc/letsencrypt \
  -v /var/www/certbot:/var/www/certbot \
  certbot/certbot certonly \
  --webroot -w /var/www/certbot \
  -d "${DOMAIN}" \
  --email "${EMAIL}" \
  --agree-tos \
  --no-eff-email \
  --non-interactive

docker rm -f intra-certbot-nginx >/dev/null 2>&1 || true

echo "3. Запуск основного стека (Nginx TLS 1.3 + API + SQLite)..."
docker compose up -d --build
echo "Готово: https://${DOMAIN}/ (PWA) и https://${DOMAIN}/portal/ (Карта и логи)"
