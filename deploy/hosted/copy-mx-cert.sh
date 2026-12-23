#!/bin/sh
# Copy the MX host's certificate and key out of Caddy's storage into the inbound bridge's own directory.
# Runs inside a throwaway container started by sync-mx-cert.sh (as root, with no network), never in the
# bridge. Only those two files are read from Caddy's storage and nothing else is copied.
#
#   copy-mx-cert.sh <caddy-storage-dir> <destination-dir> <mx-host> <owner-uid>
#
# The certificate is written 0444 and the key 0400, both owned by <owner-uid>; each is replaced
# atomically, and nothing is touched when the files have not changed. Exits 0 when the destination is up
# to date or updated, 1 when Caddy has no certificate for the host yet.
set -eu
src=${1:?caddy storage directory}
dst=${2:?destination directory}
host=${3:?mx host}
owner=${4:?owner uid}

case "$host" in
  ''|*[!A-Za-z0-9.-]*|.*|*..*) echo "The MX host is not a plain host name." >&2; exit 2 ;;
esac
dir="$src/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$host"
cert="$dir/$host.crt"
key="$dir/$host.key"
if [ ! -f "$cert" ] || [ ! -f "$key" ]; then
  echo "Caddy has no certificate for the MX host yet. Check that its DNS record points here and that ports 80 and 443 are open, then run this again." >&2
  exit 1
fi
if [ -f "$dst/mx.crt" ] && [ -f "$dst/mx.key" ] && cmp -s "$cert" "$dst/mx.crt" && cmp -s "$key" "$dst/mx.key"; then
  echo "The certificate is already up to date."
  exit 0
fi
umask 077
mkdir -p "$dst"
cp "$cert" "$dst/.mx.crt.new"
cp "$key" "$dst/.mx.key.new"
chmod 0444 "$dst/.mx.crt.new"
chmod 0400 "$dst/.mx.key.new"
if [ "$(id -u)" = 0 ]; then chown "$owner:$owner" "$dst/.mx.crt.new" "$dst/.mx.key.new" "$dst"; fi
mv -f "$dst/.mx.key.new" "$dst/mx.key"
mv -f "$dst/.mx.crt.new" "$dst/mx.crt"
chmod 0555 "$dst"
echo "Copied the certificate for the MX host."
