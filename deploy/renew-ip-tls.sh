#!/bin/sh
# Run from the production deployment directory after the initial ACME webroot issuance.
set -eu
cd "$(dirname "$0")/.."
ip=$1
case "$ip" in ''|*[!0-9.]*) exit 2;; esac
runtime="$PWD/.release-state/nginx"
config="$PWD/.release-state/letsencrypt"
docker run --rm -v "$config:/etc/letsencrypt" -v "$runtime/acme:/webroot" \
  certbot/certbot:latest renew --cert-name "$ip" --quiet
source="$config/live/$ip"
target="$runtime/tls"
if sudo -n cmp -s "$source/fullchain.pem" "$target/fullchain.pem" && \
   sudo -n cmp -s "$source/privkey.pem" "$target/privkey.pem"; then exit 0; fi
sudo -n install -d -m 0700 "$target"
for filename in fullchain.pem privkey.pem; do
  sudo -n install -m 0600 "$source/$filename" "$target/$filename.new"
  sudo -n mv "$target/$filename.new" "$target/$filename"
done
docker exec my-youtube-edge-1 nginx -t
docker exec my-youtube-edge-1 nginx -s reload
