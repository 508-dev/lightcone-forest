#!/bin/sh
# Copy the MX host's certificate and key out of Caddy's storage into the inbound bridge's own directory.
# Runs inside a throwaway container started by sync-mx-cert.sh (as root, with no network), never in the
# bridge. Only those two files are read from Caddy's storage and nothing else is copied.
#
#   copy-mx-cert.sh <caddy-storage-dir> <destination-dir> <mx-host> <owner-uid>
#
# The pair is published as a unit: both files go into a new directory <destination>/releases/<id>, the pair
# is checked there (the key must match the certificate, using python3's ssl module, which the image has),
# and only then does the symlink <destination>/current switch to it, by one atomic rename. The bridge reads
# current/mx.crt and current/mx.key, so it only ever sees a complete, matching old pair or a complete,
# matching new one, also after a crash or a power cut halfway. The previous release is kept; older ones are
# removed. Releases are 0555 directories with the certificate 0444 and the key 0400, owned by <owner-uid>.
# Concurrent runs take turns (flock). Exit 0: up to date or updated. 1: Caddy has no certificate for the host
# yet. 2: bad arguments. 3: another run is in progress. 4: the new pair did not check out; nothing changed.
set -eu
# Arguments are checked here rather than with ${N:?}, whose exit status differs between shells (dash 2, bash 1).
if [ $# -ne 4 ] || [ -z "$1" ] || [ -z "$2" ]; then
  echo "Usage: copy-mx-cert.sh <caddy-storage-dir> <destination-dir> <mx-host> <owner-uid>" >&2
  exit 2
fi
src=$1
dst=$2
host=$3
owner=$4

case "$host" in
  ''|*[!A-Za-z0-9.-]*|.*|*..*) echo "The MX host is not a plain host name." >&2; exit 2 ;;
esac
case "$owner" in (*[!0-9]*|'') echo "The owner must be a numeric user id." >&2; exit 2 ;; esac
dir="$src/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$host"
cert="$dir/$host.crt"
key="$dir/$host.key"
if [ ! -f "$cert" ] || [ ! -f "$key" ]; then
  echo "Caddy has no certificate for the MX host yet. Check that its DNS record points here and that ports 80 and 443 are open, then run this again." >&2
  exit 1
fi

umask 077
mkdir -p "$dst/releases"
exec 9>"$dst/.lock"
if ! command -v flock >/dev/null 2>&1; then echo "flock is needed to serialise runs." >&2; exit 2; fi
if ! flock -n 9; then echo "Another run is copying the certificate; try again in a moment." >&2; exit 3; fi

# Left-overs of an interrupted run never become a release; clear them first.
for old in "$dst"/releases/.new-*; do [ -e "$old" ] || continue; chmod -R u+w "$old" 2>/dev/null || true; rm -rf "$old"; done
rm -f "$dst"/.current.new

if [ -d "$dst/current" ] && cmp -s "$cert" "$dst/current/mx.crt" && cmp -s "$key" "$dst/current/mx.key"; then
  echo "The certificate is already up to date."
  exit 0
fi

stage=$(mktemp -d "$dst/releases/.new-XXXXXX")
# Whatever this run made and did not publish is removed on the way out: the stage, a release that was moved into
# place but never became `current`, and the half-made symlink.
unpublished=
trap 'chmod -R u+w "$stage" 2>/dev/null || true; rm -rf "$stage"
      if [ -n "$unpublished" ]; then chmod -R u+w "$unpublished" 2>/dev/null || true; rm -rf "$unpublished"; fi
      rm -f "$dst/.current.new"' EXIT
cp "$cert" "$stage/mx.crt"
cp "$key" "$stage/mx.key"
# The pair must load together: this fails for a key that does not belong to the certificate, or a damaged file.
if ! python3 -I -c 'import ssl, sys
c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
c.load_cert_chain(sys.argv[1], sys.argv[2])' "$stage/mx.crt" "$stage/mx.key" 2>/dev/null; then
  echo "The new certificate and key do not match or cannot be read; keeping the current ones." >&2
  exit 4
fi
chmod 0444 "$stage/mx.crt"
chmod 0400 "$stage/mx.key"
if [ "$(id -u)" = 0 ]; then chown "$owner:$owner" "$stage/mx.crt" "$stage/mx.key" "$stage"; fi
chmod 0555 "$stage"

release="r$(date -u +%Y%m%dT%H%M%SZ)-$$"
mv "$stage" "$dst/releases/$release"
unpublished="$dst/releases/$release"
ln -s "releases/$release" "$dst/.current.new"
mv -T "$dst/.current.new" "$dst/current"
unpublished=
if [ "$(id -u)" = 0 ]; then chown -h "$owner:$owner" "$dst/current"; chown "$owner:$owner" "$dst" "$dst/releases"; chmod 0555 "$dst" "$dst/releases"; fi
trap - EXIT

# Keep this release and the newest one before it (exact names, nothing else).
now=$(basename "$(readlink "$dst/current")")
before=$(ls -1 "$dst/releases" | sort | grep -vxF "$now" | tail -n 1 || true)
for name in $(ls -1 "$dst/releases"); do
  if [ "$name" = "$now" ] || [ "$name" = "$before" ]; then continue; fi
  chmod -R u+w "$dst/releases/$name" 2>/dev/null || true
  rm -rf "$dst/releases/$name"
done
echo "Copied the certificate for the MX host."
