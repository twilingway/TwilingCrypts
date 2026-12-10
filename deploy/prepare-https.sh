#!/bin/sh
set -eu
stage=/root/twilingcrypts-migration-20261210
domain=twilingcrypts-bot.twiling.ru
site=/etc/nginx/sites-available/$domain
test ! -e "$site"
test ! -e "/etc/nginx/sites-enabled/$domain"
install -d -m 755 /var/www/twilingcrypts-bot
cat > "$site" <<'CONF'
server {
    listen 80;
    listen [::]:80;
    server_name twilingcrypts-bot.twiling.ru;
    root /var/www/twilingcrypts-bot;
    location ^~ /.well-known/acme-challenge/ { try_files $uri =404; }
    location / { return 503; }
}
CONF
ln -s "$site" "/etc/nginx/sites-enabled/$domain"
nginx -t
systemctl reload nginx
certbot certonly --webroot -w /var/www/twilingcrypts-bot -d "$domain" --cert-name "$domain" --non-interactive --agree-tos
cp "$stage/twilingcrypts-bot.nginx.conf" "$site"
nginx -t
systemctl reload nginx
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/twilingcrypts-nginx-reload <<'HOOK'
#!/bin/sh
set -eu
/usr/sbin/nginx -t
systemctl reload nginx
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/twilingcrypts-nginx-reload
echo 'Bot HTTPS configured; gateway was not restarted.'
