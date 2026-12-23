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
