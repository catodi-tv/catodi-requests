#!/usr/bin/env bash
# The steps of the Gitea workflows (.gitea/workflows), runnable by hand from the repo root. Needs bash, git and
# docker (with buildx) on the runner, nothing else. Limits and measured figures: deploy/gitea-runner-limits.md.
#
#   deploy/ci.sh run [--pg] [--docker] [--image <image>] <stage> <memory> <script>
#       Runs <script> (sh -e) in a throwaway container with the committed tree of HEAD (and .git) in /src, capped at <memory>
#       (no swap). --pg adds a throwaway pgvector Postgres as TEST_DATABASE_URL. Prints the stage's peak memory;
#       an out-of-memory kill fails the stage loudly and must not be retried (raise the cap only if the host has room).
#       --docker is for steps that drive Docker themselves (the release matrix): the checkout is mounted at its own
#       path instead of copied (bind mounts the script asks the daemon for name host paths), with the host's Docker
#       socket, a copy of the caller's docker CLI and its compose/buildx plugins, and the caller's GITHUB_SHA, TAG,
#       REGISTRY_* and CATODI_* variables. Files the script leaves in the checkout are handed back to the caller's user.
#   deploy/ci.sh ws <dir>...
#       Inside a stage: each listed workspace's "typecheck" and "test" scripts, when it has them (a missing
#       folder is skipped). `bun run --if-present` is no help: it falls through to /usr/bin/test.
#   deploy/ci.sh image <server|worker|music|requests> [--push]
#       server, worker: builds both images as :<sha> and :latest, runs the install smoke (tools/smoke.sh --compose) on
#       that pair, then pushes the named one. music, requests: builds that image, checks that it starts, then pushes it.
#       CATODI_BUILD names the build and its tag (default: HEAD); the GitHub export passes the exported commit.
#       TMDB_TOKEN (optional) becomes the server image's own TMDB token.
#
# CI_PREFIX names the containers (default catodi-ci); BUN_IMAGE the default image of `run`.
set -euo pipefail
cd "$(dirname "$0")/.."

prefix=${CI_PREFIX:-catodi-ci}
registry=ghcr.io/catodi-tv

run() {
  local pg=0 dock=0 image=${BUN_IMAGE:-oven/bun:1.4.5}
  while [[ ${1:-} == --* ]]; do
    case $1 in
      --pg) pg=1; shift ;;
      --docker) dock=1; shift ;;
      --image) image=$2; shift 2 ;;
      *) echo "unknown option $1" >&2; exit 2 ;;
    esac
  done
  local stage=$1 mem=$2 script=$3
  local name="$prefix-$stage-$$" log workdir=/src extra=()
  log=$(mktemp)
  # shellcheck disable=SC2064
  trap "docker rm -f $name $name-pg >/dev/null 2>&1; docker network rm $name >/dev/null 2>&1; rm -f $log" EXIT
  docker network create "$name" >/dev/null
  if ((pg)); then
    docker run -d --name "$name-pg" --network "$name" --network-alias pg \
      -e POSTGRES_USER=catodi -e POSTGRES_PASSWORD=catodi -e POSTGRES_DB=catodi pgvector/pgvector:pg17 >/dev/null
    for _ in $(seq 1 60); do docker exec "$name-pg" pg_isready -q -U catodi -d catodi && break; sleep 1; done
  fi
  if ((dock)); then
    workdir=$PWD
    # --mount, not -v: a path the daemon's host lacks fails here instead of being created there as an empty folder.
    extra=(--mount "type=bind,src=$workdir,dst=$workdir" --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock
      -e "CI_OWNER=$(id -u):$(id -g)")
    local v
    for v in GITHUB_SHA TAG REGISTRY_USER REGISTRY_TOKEN $(compgen -e | grep '^CATODI_' || true); do extra+=(-e "$v"); done
  fi
  # The wrapper prints the cgroup's peak and OOM-kill count after the script, whatever its exit code.
  docker create --name "$name" --network "$name" --memory "$mem" --memory-swap "$mem" -w "$workdir" \
    -e CI=1 -e TEST_DATABASE_URL=postgres://catodi:catodi@pg:5432/catodi \
    -e BUN_INSTALL_CACHE_DIR=/bun-cache -v catodi-ci-bun-cache:/bun-cache "${extra[@]}" \
    --entrypoint sh "$image" -c '
      sh -ec "$1"; s=$?
      [ -z "$CI_OWNER" ] || chown -R "$CI_OWNER" .
      echo "peak memory ($2): $(cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo n/a) bytes"
      echo "oom kills ($2): $(sed -n "s/^oom_kill //p" /sys/fs/cgroup/memory.events 2>/dev/null || echo 0)"
      exit $s' _ "$script" "$stage" >/dev/null
  if ((dock)); then
    # The caller's docker CLI and its plugins (compose, buildx), copied from this side like the tree below.
    docker cp -q "$(command -v docker)" "$name:/usr/local/bin/docker"
    # shellcheck disable=SC2046
    tar -chPf - --transform 's|^.*/|usr/local/libexec/docker/cli-plugins/|' \
      $(docker info --format '{{range .ClientInfo.Plugins}}{{.Path}} {{end}}') | docker cp -q - "$name:/"
  else
    git archive --format=tar --prefix=src/ HEAD | docker cp - "$name:/"
    # The history too, for the trailer scan of `bun run check` (a plain clone; a worktree's .git is only a pointer).
    [[ -d .git ]] && tar -cf - .git | docker cp - "$name:/src"
  fi
  docker start -a "$name" 2>&1 | tee "$log" || true
  local status
  status=$(docker inspect -f '{{.State.ExitCode}}' "$name")
  if [[ $(docker inspect -f '{{.State.OOMKilled}}' "$name") == true ]] || grep -q "^oom kills ($stage): [1-9]" "$log"; then
    echo "::error::stage $stage ran out of memory (cap $mem). Do not retry: see deploy/gitea-runner-limits.md"
    exit 1
  fi
  exit "$status"
}

ws() {
  local d s
  for d in "$@"; do
    [[ -f $d/package.json ]] || continue
    for s in typecheck test; do
      if grep -q "\"$s\":" "$d/package.json"; then
        echo "▶ $d $s"
        (cd "$d" && bun run "$s")
      fi
    done
  done
}

image() {
  local which=$1 push=${2:-} sha repo out
  sha=${CATODI_BUILD:-$(git rev-parse HEAD)}
  case $which in
    server) repo=$registry/catodi ;;
    worker) repo=$registry/catodi-worker ;;
    music | requests) repo=$registry/catodi-$which ;;
    *) echo "image server|worker|music|requests" >&2; exit 2 ;;
  esac
  docker buildx version >/dev/null || { echo "::error::docker buildx missing on the runner"; exit 1; }
  if [[ $which == music || $which == requests ]]; then
    docker buildx build --load --progress=plain -f "servers/$which/Dockerfile" --build-arg "CATODI_BUILD=${sha:0:12}" \
      -t "$repo:$sha" -t "$repo:latest" .
    # Without its database or config the bundle stops and says so: proves that it loads.
    out=$(timeout 60 docker run --rm -e DATABASE_URL=postgres://127.0.0.1:1/none "$repo:$sha" 2>&1 || true)
    grep -qE 'is not usable|ECONNREFUSED|database' <<<"$out" || { echo "::error::the image did not start: $out"; exit 1; }
    push_image "$push" "$repo" "$sha"
    return
  fi
  # Both images, always: the install smoke needs the pair, and this commit's pair is the one to prove (also on a
  # fresh runner with an empty registry). Cold builds take seconds.
  docker buildx build --load --progress=plain -f servers/catodi/Dockerfile --build-arg "CATODI_BUILD=${sha:0:12}" \
    --build-arg "CATODI_TMDB_TOKEN=${TMDB_TOKEN:-}" \
    -t "$registry/catodi:$sha" -t "$registry/catodi:latest" .
  docker buildx build --load --progress=plain -f workers/transcode/Dockerfile \
    -t "$registry/catodi-worker:$sha" -t "$registry/catodi-worker:latest" .
  # CPU smoke encode: libx264 from the pinned ffmpeg, inside the worker image as shipped.
  docker run --rm "$registry/catodi-worker:$sha" \
    ffmpeg -hide_banner -v error -f lavfi -i testsrc2=d=2:s=320x240 -c:v libx264 -f null -
  CATODI_SMOKE_PROJECT="$prefix-smoke-$$" tools/smoke.sh --compose
  push_image "$push" "$repo" "$sha"
}

push_image() {
  local push=$1 repo=$2 sha=$3
  if [[ $push == --push ]]; then
    printf '%s' "${REGISTRY_TOKEN:?the REGISTRY_TOKEN secret is missing}" |
      docker login "${registry%%/*}" -u "${REGISTRY_USER:?}" --password-stdin
    docker push "$repo:$sha"
    # On GitHub `latest` is the newest release: release.yml moves it.
    [[ -n ${NO_LATEST:-} ]] || docker push "$repo:latest"
  fi
}

cmd=${1:?usage: deploy/ci.sh run … | image …}
shift
case $cmd in
  run) run "$@" ;;
  ws) ws "$@" ;;
  image) image "$@" ;;
  *) echo "unknown command $cmd" >&2; exit 2 ;;
esac
