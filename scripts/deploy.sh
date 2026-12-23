#!/usr/bin/env bash
# Deploys the image CI built for a commit to a home server.
#
#   DEPLOY_HOST=<ssh host> scripts/deploy.sh [git-ref]      default ref: origin/main
#
# FRESH=1 allows a start without a database, for a new installation only.
# The commit's compose.prod.yaml and its image (ghcr tag sha-<7>) travel together, so
# deploying an older ref is the rollback. A verified copy of the database is taken into
# backups/ before each deploy.
#
# Variables: DEPLOY_HOST (required), APP_DIR (default /srv/family-brief).
# APP_DIR with its .env (see .env.prod.example) is prepared on the host beforehand.
set -euo pipefail

HOST="${DEPLOY_HOST:-}"
[[ -n "$HOST" ]] || { echo "DEPLOY_HOST is not set: DEPLOY_HOST=<ssh host> scripts/deploy.sh [git-ref]" >&2; exit 1; }
DIR="${APP_DIR:-/srv/family-brief}"
ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
REF="${1:-origin/main}"
# ssh joins its arguments with spaces: a path with spaces or quotes would break the remote command.
[[ "$DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "APP_DIR must be an absolute path without spaces: $DIR" >&2; exit 1; }

[[ "$REF" == origin/* ]] && git -C "$ROOT" fetch -q origin
SHA="$(git -C "$ROOT" rev-parse --verify --short=7 "$REF^{commit}")"
TAG="sha-$SHA"
COMPOSE="$(git -C "$ROOT" show "$SHA:compose.prod.yaml")" \
  || { echo "$REF has no compose.prod.yaml: this commit cannot be deployed" >&2; exit 1; }
# Older files keep the data in a named volume, which would start the service without it.
[[ "$COMPOSE" == *"./data:/app/data"* ]] \
  || { echo "$REF predates the ./data layout: this commit cannot be deployed" >&2; exit 1; }

# A unique upload name per run, so two simultaneous deploys cannot swap each other's file;
# everything else on the host runs under a lock.
NEXT="compose.next.$SHA.$$.yaml"

echo "deploying $REF ($TAG) to $HOST:$DIR"
# Nobody else on the host may change what is about to be started.
printf '%s\n' "$COMPOSE" | ssh "$HOST" "umask 077; test -d '$DIR' || { echo '$DIR does not exist on the host; see README.md' >&2; exit 1; }; cat > '$DIR/$NEXT'"
ssh "$HOST" bash -s -- "$DIR" "$TAG" "$NEXT" "${FRESH:-0}" < "$ROOT/scripts/deploy-remote.sh"
