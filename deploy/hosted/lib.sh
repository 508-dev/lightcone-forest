#!/usr/bin/env bash
# Shell helpers for the hosted scripts. Sourced, not executed.
# Reads only named keys from an env file, line by line, never executes it as shell and never
# exports unrelated secrets to child processes.

read_env_value() {
  local key=$1 file=${2:-} line value=''
  [ -n "$file" ] && [ -r "$file" ] || return 0
  line=$(grep -m1 -E "^[[:space:]]*${key}=" "$file" || true)
  [ -n "$line" ] || return 0
  value=${line#*=}
  value=${value%$'\r'}
  case "$value" in
    \"*) value=${value#\"}; value=${value%\"} ;;
    \'*) value=${value#\'}; value=${value%\'} ;;
  esac
  printf '%s' "$value"
}

# load_env_keys <file> KEY... : fill unset/empty shell variables from the env file.
load_env_keys() {
  local file=$1
  shift
  local key value
  for key in "$@"; do
    if [ -z "${!key:-}" ]; then
      value=$(read_env_value "$key" "$file")
      if [ -n "$value" ]; then printf -v "$key" '%s' "$value"; fi
    fi
  done
}

# compose_file_args <files>: set COMPOSE_FILE_ARGS to the `-f` flags for a colon-separated list of compose
# files, for example "compose.yaml:compose.inbound.yaml" (the base file first, then its overrides).
compose_file_args() {
  COMPOSE_FILE_ARGS=()
  local list file
  IFS=: read -r -a list <<<"$1"
  for file in "${list[@]}"; do
    if [ -n "$file" ]; then COMPOSE_FILE_ARGS+=(-f "$file"); fi
  done
}

# --- S3-compatible off-site target (Backblaze B2), using curl --aws-sigv4 -------------------------
# Credentials are passed to curl only through its config on stdin, never in argv or a file.

file_size() {
  stat -c %s "$1"
}

s3_parse_uri() {
  local uri=$1 rest
  case "$uri" in
    s3://*) ;;
    *) echo "Expected an s3://bucket/prefix URI (got: $uri)" >&2; return 1 ;;
  esac
  if [[ "$uri" == *[[:space:]]* ]]; then
    echo "S3 URI must not contain whitespace" >&2; return 1
  fi
  rest=${uri#s3://}
  S3_BUCKET=${rest%%/*}
  if [ -z "$S3_BUCKET" ] || [[ "$S3_BUCKET" == *[!A-Za-z0-9._-]* ]]; then
    echo "S3 URI has an invalid bucket name" >&2; return 1
  fi
  if [ "$rest" = "$S3_BUCKET" ]; then
    S3_KEY=""
  else
    S3_KEY=${rest#*/}
  fi
}

s3_require_config() {
  local endpoint=${LF_BACKUP_S3_ENDPOINT:-}
  local region=${LF_BACKUP_S3_REGION:-}
  local key_id=${LF_BACKUP_S3_KEY_ID:-}
  local secret=${LF_BACKUP_S3_SECRET:-}
  case "$endpoint" in
    https://?*) ;;
    *) echo "Set LF_BACKUP_S3_ENDPOINT to an https:// endpoint (for example https://s3.eu-central-003.backblazeb2.com)" >&2; return 1 ;;
  esac
  if [[ "$endpoint" == *[[:space:]]* ]]; then echo "LF_BACKUP_S3_ENDPOINT must not contain whitespace" >&2; return 1; fi
  endpoint=${endpoint%/}
  if [ -z "$region" ] || [[ "$region" == *[[:space:]/]* ]]; then
    echo "Set LF_BACKUP_S3_REGION (for example eu-central-003)" >&2; return 1
  fi
  if [ -z "$key_id" ]; then echo "Set LF_BACKUP_S3_KEY_ID" >&2; return 1; fi
  if [ -z "$secret" ]; then echo "Set LF_BACKUP_S3_SECRET" >&2; return 1; fi
  if [[ "$key_id" == *$'\n'* || "$key_id" == *$'\r'* || "$secret" == *$'\n'* || "$secret" == *$'\r'* ]]; then
    echo "LF_BACKUP_S3_KEY_ID and LF_BACKUP_S3_SECRET must be single-line values" >&2; return 1
  fi
  S3_ENDPOINT=$endpoint
  S3_REGION=$region
  S3_KEY_ID=$key_id
  S3_SECRET=$secret
}

s3_url() {
  printf '%s/%s/%s' "$S3_ENDPOINT" "$S3_BUCKET" "$S3_KEY"
}

_curl_config_escape() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  printf '%s' "$value"
}

# s3_curl <max-time-seconds> <curl args...>: signs with SigV4 and reads credentials from stdin config.
s3_curl() {
  local max_time=$1
  shift
  printf 'user = "%s:%s"\n' "$(_curl_config_escape "$S3_KEY_ID")" "$(_curl_config_escape "$S3_SECRET")" |
    curl -K - --silent --show-error --globoff \
      --aws-sigv4 "aws:amz:${S3_REGION}:s3" \
      --connect-timeout 10 --max-time "$max_time" "$@"
}

_s3_retryable_status() {
  case "$1" in
    408|429|500|502|503|504) return 0 ;;
    *) return 1 ;;
  esac
}

_header_value() {
  local name=$1 file=$2 line key value
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case "$line" in *:*) ;; *) continue ;; esac
    key=${line%%:*}
    if [ "${key,,}" = "${name,,}" ]; then
      value=${line#*:}
      value=${value#"${value%%[![:space:]]*}"}
      value=${value%"${value##*[![:space:]]}"}
      printf '%s' "$value"
      return 0
    fi
  done < "$file"
  return 1
}

# s3_head <url>: sets S3_STATUS (200 or 404), S3_SIZE and S3_ETAG. Retries transient failures.
s3_head() {
  local url=$1 tmp headers code rc attempt=1
  tmp=$(mktemp -d)
  while :; do
    headers="$tmp/headers"
    : > "$headers"
    set +e
    code=$(s3_curl 30 --head --output /dev/null --dump-header "$headers" --write-out '%{http_code}' "$url")
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] && { [ "$code" = "200" ] || [ "$code" = "404" ]; }; then
      S3_STATUS=$code
      S3_SIZE=$(_header_value Content-Length "$headers" || true)
      S3_ETAG=$(_header_value ETag "$headers" || true)
      rm -rf "$tmp"
      return 0
    fi
    if [ "$rc" -eq 0 ] && ! _s3_retryable_status "$code"; then
      echo "S3 HEAD failed (HTTP $code)" >&2
      rm -rf "$tmp"
      return 1
    fi
    if [ "$attempt" -ge 3 ]; then
      if [ "$rc" -ne 0 ]; then echo "S3 HEAD failed (curl exit $rc)" >&2
      else echo "S3 HEAD failed (HTTP $code)" >&2; fi
      rm -rf "$tmp"
      return 1
    fi
    sleep "$attempt"
    attempt=$((attempt + 1))
  done
}

# s3_put <url> <file>: single-part PUT. Retries transient failures.
s3_put() {
  local url=$1 file=$2 code rc attempt=1
  while :; do
    set +e
    code=$(s3_curl 1800 --request PUT --upload-file "$file" --output /dev/null --write-out '%{http_code}' "$url")
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] && [[ "$code" == 2[0-9][0-9] ]]; then
      return 0
    fi
    if [ "$rc" -eq 0 ] && ! _s3_retryable_status "$code"; then
      echo "S3 PUT failed (HTTP $code)" >&2
      return 1
    fi
    if [ "$attempt" -ge 3 ]; then
      if [ "$rc" -ne 0 ]; then echo "S3 PUT failed (curl exit $rc)" >&2
      else echo "S3 PUT failed (HTTP $code)" >&2; fi
      return 1
    fi
    sleep "$attempt"
    attempt=$((attempt + 1))
  done
}

# s3_get <url> <output>: downloads the object. Sets S3_SIZE and S3_ETAG from the response.
s3_get() {
  local url=$1 output=$2 tmp headers code rc attempt=1
  tmp=$(mktemp -d)
  while :; do
    headers="$tmp/headers"
    : > "$headers"
    rm -f "$output.part"
    set +e
    code=$(s3_curl 600 --request GET --output "$output.part" --dump-header "$headers" --write-out '%{http_code}' "$url")
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] && [ "$code" = "200" ]; then
      mv "$output.part" "$output"
      S3_SIZE=$(_header_value Content-Length "$headers" || true)
      S3_ETAG=$(_header_value ETag "$headers" || true)
      rm -rf "$tmp"
      return 0
    fi
    rm -f "$output.part"
    if [ "$rc" -eq 0 ] && ! _s3_retryable_status "$code"; then
      echo "S3 GET failed (HTTP $code)" >&2
      rm -rf "$tmp"
      return 1
    fi
    if [ "$attempt" -ge 3 ]; then
      if [ "$rc" -ne 0 ]; then echo "S3 GET failed (curl exit $rc)" >&2
      else echo "S3 GET failed (HTTP $code)" >&2; fi
      rm -rf "$tmp"
      return 1
    fi
    sleep "$attempt"
    attempt=$((attempt + 1))
  done
}

s3_etag_matches() {
  local md5=$1 etag=$2 clean
  clean=${etag#"${etag%%[![:space:]]*}"}
  clean=${clean%"${clean##*[![:space:]]}"}
  clean=${clean#W/}
  clean=${clean#\"}
  clean=${clean%\"}
  if [[ "$clean" =~ ^[0-9a-fA-F]{32}$ ]]; then
    [ "${clean,,}" = "${md5,,}" ] || return 1
  fi
  return 0
}

# s3_download_uri <s3://bucket/key> <destination>: fetch and verify a named object (restore).
s3_download_uri() {
  local uri=$1 dest=$2 size md5
  s3_parse_uri "$uri" || return 1
  s3_require_config || return 1
  s3_get "$(s3_url)" "$dest" || return 1
  size=$(file_size "$dest")
  if [ -n "$S3_SIZE" ] && [ "$S3_SIZE" != "$size" ]; then
    echo "Downloaded object size mismatch (expected $S3_SIZE, got $size)" >&2
    return 1
  fi
  md5=$(md5sum "$dest" | awk '{print $1}')
  if ! s3_etag_matches "$md5" "$S3_ETAG"; then
    echo "Downloaded object ETag mismatch" >&2
    return 1
  fi
}
