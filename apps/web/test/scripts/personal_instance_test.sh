#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
SCRIPT="$ROOT/ops/personal-instance"
COMPOSE="$ROOT/ops/compose.personal.yml"
DOCKERFILE="$ROOT/apps/web/Dockerfile"

# shellcheck source=apps/web/test/scripts/lib/config_assertions.sh
source "$ROOT/apps/web/test/scripts/lib/config_assertions.sh"

bash -n "$SCRIPT"
bash -n "$ROOT/.devcontainer/entrypoint.sh"

assert_active_line "$COMPOSE" "image: postgres:17"
assert_active_line "$COMPOSE" "elef_personal_postgres:/var/lib/postgresql/data"
assert_active_line "$COMPOSE" "elef_personal_storage:/rails/apps/web/storage"
assert_active_line "$COMPOSE" "condition: service_healthy"
assert_active_line "$DOCKERFILE" "RAILS_ENV=production"
assert_active_line "$DOCKERFILE" "assets:precompile"
assert_active_line "$SCRIPT" "pg_dump --format=custom"
assert_active_line "$SCRIPT" "pg_restore --clean --if-exists"
assert_active_line "$SCRIPT" "--confirm"
assert_active_line "$DOCKERFILE" "AS build"
assert_active_line "$DOCKERFILE" "AS runtime"
assert_active_line "$DOCKERFILE" "ca-certificates curl libpq5"
if grep -Fq "deb.nodesource.com" "$DOCKERFILE"; then
  echo "the production Dockerfile must use the Node image instead of NodeSource" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin"
cat > "$tmp/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$DOCKER_ARGS_FILE"
DOCKER
chmod +x "$tmp/bin/docker"
touch "$tmp/env"
DOCKER_ARGS_FILE="$tmp/args" ELEF_PERSONAL_ENV_FILE="$tmp/missing.env" \
  "$SCRIPT" help >/dev/null
DOCKER_ARGS_FILE="$tmp/args" ELEF_PERSONAL_ENV_FILE="$tmp/env" \
  PATH="$tmp/bin:$PATH" "$SCRIPT" logs
docker_args=()
while IFS= read -r docker_arg; do
  docker_args+=("$docker_arg")
done < "$tmp/args"
docker_arg_count="${#docker_args[@]}"
[[ "${docker_args[$((docker_arg_count - 2))]}" == "logs" && "${docker_args[$((docker_arg_count - 1))]}" == "--follow" ]]
if grep -Fxq '' "$tmp/args"; then
  echo "personal instance logs passed an empty Docker argument" >&2
  exit 1
fi

assert_active_line_rejects_comments

echo "personal instance checks passed"
