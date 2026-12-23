#!/usr/bin/env bash
# Runs on the host, sent over ssh stdin by scripts/deploy.sh:
#   deploy-remote.sh DIR TAG UPLOADED_COMPOSE FRESH
#
# The script is read from stdin, so everything is inside main(): bash parses the whole body
# before running it, and main detaches stdin at once, so docker cannot eat the rest.
set -euo pipefail
umask 077

main() {
  exec </dev/null
  local dir="$1" tag="$2" next="$3" fresh="$4"
  local repo="ghcr.io/benyaming/family-digest"
  local stamp; stamp="$(date -u +%Y%m%dT%H%M%SZ)"

  cd "$dir"
  # Both temporary files belong to this run: the EXIT trap never removes a parallel deploy's.
  NEXT_FILE="$next"
  STAGED_FILE="compose.new.$$.yaml"
  trap 'rm -f "$NEXT_FILE" "$STAGED_FILE"' EXIT
  [[ -f .env ]] || { echo "$dir/.env is missing; see .env.prod.example" >&2; exit 1; }
  [[ -z "$(find -L .env -prune -perm -040)$(find -L .env -prune -perm -004)" ]] \
    || { echo "$dir/.env holds secrets and is readable by group or others: chmod 600 it" >&2; exit 1; }

  # One deploy at a time; everything from here to up runs under the lock.
  exec 9> .deploy.lock
  flock -n 9 || { echo "another deploy is running on this host" >&2; exit 1; }

  docker pull -q "$repo:$tag" >/dev/null
  local digest_ref
  digest_ref="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$repo:$tag" | grep -m1 "^$repo@sha256:")"

  # Pinned by digest: a restart or a manual `docker compose up` on the host runs exactly
  # what was deployed.
  sed -e "s|image: $repo:latest|image: $digest_ref|" "$next" > "$STAGED_FILE"
  grep -qF "image: $digest_ref" "$STAGED_FILE" || { echo "compose.prod.yaml has no image line to pin" >&2; exit 1; }
  docker compose -f "$STAGED_FILE" config -q

  # Created by this user, not by Docker: a mount point Docker creates belongs to root.
  mkdir -p -m 700 data backups releases
  local d
  for d in data backups; do
    [[ -O "$d" ]] || { echo "$dir/$d does not belong to $(id -un) (created by Docker as root?); fix it by hand" >&2; exit 1; }
  done
  # mkdir -m leaves an existing directory's mode alone.
  chmod 700 data backups releases
  local ids; ids="$(id -u):$(id -g)"
  [[ "$ids" == "1000:1000" ]] || { echo "the container runs as 1000:1000 but the deploy runs as $ids: it could not share the data" >&2; exit 1; }

  # A database that is not where it should be must not turn into an empty one.
  [[ -s data/family.sqlite || "$fresh" == 1 ]] \
    || { echo "there is no $dir/data/family.sqlite; for a new installation run with FRESH=1" >&2; exit 1; }

  # Only the settings are checked: starting the app would log in to WhatsApp and Telegram
  # next to the running one.
  docker compose -f "$STAGED_FILE" run --rm --no-deps -T family-brief \
    node --input-type=module -e 'import {loadConfig,loadEnv} from "/app/dist/config.js"; loadConfig(); loadEnv();' \
    || { echo "the new image rejects these settings; the service was not touched" >&2; exit 1; }

  # A verified copy before anything changes, taken while the service runs and made by the new
  # image, which also proves that it can read the current database. The data mount is writable
  # on purpose: reading a WAL database needs its -shm file.
  local copy=""
  if [[ -s data/family.sqlite ]]; then
    copy="$dir/backups/predeploy-$stamp.sqlite"
    docker run --rm --network none --user 1000:1000 --read-only \
      --cap-drop ALL --security-opt no-new-privileges:true \
      -v "$dir/data:/data" -v "$dir/backups:/backups" \
      "$digest_ref" node dist/backup.js /data/family.sqlite "/backups/predeploy-$stamp.sqlite" \
      || { echo "the copy before the deploy failed; the service was not touched" >&2; exit 1; }
    [[ -s "$copy" ]] || { echo "there is no copy before the deploy; stopping" >&2; exit 1; }
    echo "copy before the deploy: $copy"
  fi

  [[ -f compose.yaml ]] && cp compose.yaml "releases/$stamp.yaml"
  mv "$STAGED_FILE" compose.yaml

  if ! docker compose up -d --wait --remove-orphans; then
    echo "deploy failed. Logs: docker compose logs family-brief" >&2
    [[ -f "releases/$stamp.yaml" ]] && echo "previous compose file: $dir/releases/$stamp.yaml (go back with scripts/deploy.sh <previous ref>)" >&2
    if [[ -n "$copy" ]]; then
      # A leftover -wal would be replayed over the restored file.
      echo "the schema is upgraded when a new version starts; if the older one cannot read it, stop the service, delete $dir/data/family.sqlite-wal and -shm, and copy $copy over $dir/data/family.sqlite" >&2
    fi
    exit 1
  fi
  echo "$stamp $tag $digest_ref" >> deploys.log
  docker compose ps
}

NEXT_FILE=""
STAGED_FILE=""

main "$@"
