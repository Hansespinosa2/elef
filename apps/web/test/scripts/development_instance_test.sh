#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
SCRIPT="$ROOT/ops/development-instance"
COMPOSE="$ROOT/ops/compose.development.yml"
DOCKERFILE="$ROOT/apps/web/Dockerfile.development"

# shellcheck source=apps/web/test/scripts/lib/config_assertions.sh
source "$ROOT/apps/web/test/scripts/lib/config_assertions.sh"

bash -n "$SCRIPT"

assert_active_line "$COMPOSE" "image: postgres:17"
assert_active_line "$COMPOSE" "elef_development_postgres:/var/lib/postgresql/data"
assert_active_line "$COMPOSE" "elef_development_storage:/rails/apps/web/storage"
assert_active_line "$COMPOSE" "Dockerfile.development"
assert_active_line "$COMPOSE" "APP_PORT:-3001"
assert_active_line "$DOCKERFILE" "RAILS_ENV=development"
assert_active_line "$COMPOSE" "bin/rails db:prepare"
assert_active_line "$COMPOSE" "RUBY_DEBUG_OPEN"
assert_active_line "$SCRIPT" "bin/rails db:migrate"
assert_active_line "$SCRIPT" "wrong Rails environment"
assert_active_line "$ROOT/apps/web/bin/dev" "bundle exec foreman"

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin"
cat > "$tmp/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$DOCKER_ARGS_FILE"
DOCKER
chmod +x "$tmp/bin/docker"
touch "$tmp/env"
DOCKER_ARGS_FILE="$tmp/args" ELEF_DEVELOPMENT_ENV_FILE="$tmp/missing.env" \
  "$SCRIPT" help >/dev/null
DOCKER_ARGS_FILE="$tmp/args" ELEF_DEVELOPMENT_ENV_FILE="$tmp/env" \
  PATH="$tmp/bin:$PATH" "$SCRIPT" logs
docker_args=()
while IFS= read -r docker_arg; do
  docker_args+=("$docker_arg")
done < "$tmp/args"
docker_arg_count="${#docker_args[@]}"
[[ "${docker_args[$((docker_arg_count - 2))]}" == "logs" && "${docker_args[$((docker_arg_count - 1))]}" == "--follow" ]]
if grep -Fxq '' "$tmp/args"; then
  echo "development instance logs passed an empty Docker argument" >&2
  exit 1
fi

assert_active_line_rejects_comments

echo "development instance checks passed"
