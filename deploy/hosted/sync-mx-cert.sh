#!/usr/bin/env bash
# Copy the MX host's TLS certificate from Caddy's storage to the inbound bridge (newsletter forwarding, #23).
#
#   LF_ENV_FILE=/etc/lightcone-forest/env deploy/hosted/sync-mx-cert.sh
#
# Caddy obtains and renews the certificate and keeps the private key readable by root only, inside its own
# data volume. The bridge must not see that volume, so this script copies just the MX host's certificate and
# key into the bridge's own volume (mx_cert) as one new release directory and switches `current` to it, so the
# bridge always sees a matching pair; owned by the bridge's user (UID 10025), key mode 0400. It uses a throwaway
# container with no network that mounts Caddy's volume read-only and the bridge's volume. The bridge notices
# new files on its own at the next connection, so nothing restarts.
#
# Run it by hand after the first deploy (once Caddy has the certificate), then daily with a systemd timer
# (deploy/hosted/systemd/) or cron; Caddy renews about 30 days before a certificate expires, so daily is
# plenty. Variables (read from LF_ENV_FILE when unset): LF_INBOUND_MX_HOST, LF_IMAGE, LF_COMPOSE_PROJECT
# (default lightcone-forest, the compose project name).
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

: "${LF_ENV_FILE:?Set LF_ENV_FILE to the env file outside the repository}"
if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
load_env_keys "$LF_ENV_FILE" LF_INBOUND_MX_HOST LF_IMAGE LF_COMPOSE_PROJECT
: "${LF_INBOUND_MX_HOST:?Set LF_INBOUND_MX_HOST in LF_ENV_FILE}"
IMAGE=${LF_IMAGE:-ghcr.io/508-dev/lightcone-forest:0.1.0}
PROJECT=${LF_COMPOSE_PROJECT:-lightcone-forest}
# The bridge's user. compose.inbound.yaml runs it as this same UID; there is no setting for it, so they cannot differ.
OWNER=10025

docker run --rm --network none --read-only --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER \
  --security-opt no-new-privileges:true --user 0:0 --entrypoint sh \
  -v "${PROJECT}_caddy_data:/caddy-data:ro" \
  -v "${PROJECT}_mx_cert:/mx-cert" \
  -v "$here/copy-mx-cert.sh:/copy-mx-cert.sh:ro" \
  "$IMAGE" /copy-mx-cert.sh /caddy-data /mx-cert "$LF_INBOUND_MX_HOST" "$OWNER"
