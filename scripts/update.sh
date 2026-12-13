#!/usr/bin/env bash
# Better-YT update helper. Runs on the host, in the folder Better-YT was
# installed in (a git checkout with docker-compose.yml). Better-YT itself
# never touches Docker: it only writes data/update/request.json.
#
#   scripts/update.sh            install the version Better-YT asked for, if any
#   scripts/update.sh v2.1.0     install that version now
#   scripts/update.sh --cron     for cron: requested updates, plus nightly
#                                automatic ones when turned on in Server settings
#
# Cron, every 10 minutes:
#   */10 * * * * cd /opt/better-yt && scripts/update.sh --cron >> data/update/helper.log 2>&1
#
# Steps: back up the database, check out the release tag, rebuild and
# restart, wait for the health check. If anything fails, it goes back to the
# previous version and database.
set -euo pipefail
cd "$(dirname "$0")/.."

env_value() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true; }
DATA="$(env_value BETTER_YT_DATA)"; DATA="${DATA:-./data}"
PORT="$(env_value BETTER_YT_PORT)"; PORT="${PORT:-3847}"
DIR="$DATA/update"
REQUEST="$DIR/request.json"
mkdir -p "$DIR"

json_field() { sed -n "s/.*\"$2\": *\"\([^\"]*\)\".*/\1/p" "$1" 2>/dev/null | head -1; }
status() {
  printf '{\n  "state": "%s",\n  "version": "%s",\n  "message": "%s",\n  "at": "%s"\n}\n' "$1" "${VERSION:-}" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DIR/status.json"
  echo "[$(date '+%F %T')] $1: $2"
}
healthy() {
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q "\"version\":\"${1#v}\""; then return 0; fi
    sleep 2
  done
  return 1
}

VERSION=""
BACKUP=""
if [[ "${1:-}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+ ]]; then
  VERSION="$1"
elif [[ -f "$REQUEST" ]]; then
  VERSION="$(json_field "$REQUEST" version)"
  BACKUP="$(json_field "$REQUEST" backup)"
elif [[ "${1:-}" == "--cron" ]] && grep -q '"autoUpdate": *true' "$DIR/config.json" 2>/dev/null; then
  hour=$((10#$(date +%H)))
  if (( hour >= 2 && hour < 5 )); then
    git fetch --tags --quiet origin
    latest="$(git tag --list 'v[0-9]*' --sort=-v:refname | grep -v -- '-' | head -1 || true)"
    current="$(curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
    if [[ -n "$latest" && "${latest#v}" != "$current" && "$(printf '%s\n%s\n' "${latest#v}" "${current%%-*}" | sort -V | tail -1)" == "${latest#v}" ]]; then
      VERSION="$latest"
    fi
  fi
fi
[[ -z "$VERSION" ]] && exit 0

status updating "Installing $VERSION"
PREVIOUS="$(git rev-parse HEAD)"
git fetch --tags --quiet origin
if ! git rev-parse --verify --quiet "refs/tags/$VERSION" >/dev/null; then
  rm -f "$REQUEST"
  status failed "There is no release tagged $VERSION."
  exit 1
fi

if [[ -z "$BACKUP" ]]; then
  BACKUP="$(docker compose exec -T better-yt node src/cli.js backup pre-update 2>/dev/null | tail -1 || true)"
fi
[[ -z "$BACKUP" ]] && { status failed "Couldn't back up the database first, so nothing was changed."; rm -f "$REQUEST"; exit 1; }

git -c advice.detachedHead=false checkout --quiet "refs/tags/$VERSION"
if docker compose up -d --build && healthy "$VERSION"; then
  rm -f "$REQUEST"
  status done "Updated to $VERSION. Backup: $BACKUP"
  exit 0
fi

status rolling-back "$VERSION didn't start; going back"
git -c advice.detachedHead=false checkout --quiet "$PREVIOUS"
docker compose stop better-yt || true
docker compose run --rm --no-deps better-yt node src/cli.js restore "$BACKUP"
docker compose up -d --build
rm -f "$REQUEST"
if healthy "$(docker compose run --rm --no-deps better-yt node src/cli.js version | tail -1)"; then
  status failed "$VERSION didn't start, so Better-YT went back to the previous version and database."
else
  status failed "$VERSION didn't start and the previous version didn't come back either. Check: docker compose logs better-yt"
fi
exit 1
