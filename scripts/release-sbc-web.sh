#!/usr/bin/env bash
# Put the Web of one main commit on the home server. Runs on the PC, also in Git Bash:
#   scripts/release-sbc-web.sh [--dry-run] <40-hex commit>
# GitHub builds and scans the image (build-sbc-web.yml); the server only loads it. If the new
# container is not healthy, the previous image goes back. Needs git, gh and ssh with key login.
set -euo pipefail

host=${DIVA_SBC_HOST:-diva-sbc}              # ssh alias
checkout=${DIVA_SBC_CHECKOUT:-diva-player}   # clone with backend/.env, relative to the server home

fail() { echo "ERROR: $*" >&2; exit 1; }

# Runs on the server, sent as text by declare -f. The image archive is on stdin.
# Its variables are global because the EXIT trap reads them.
remote() {
  set -euo pipefail
  trap '' PIPE # a lost connection must not kill the script before the previous image is back
  trap 'exit 1' INT TERM HUP
  sha=$1 dry=$2 repo=$HOME/$3 switched=0
  label='{{index .Config.Labels "org.opencontainers.image.revision"}}'
  start_web=(docker compose --project-name backend --env-file "$repo/backend/.env"
    -f "$repo/backend/docker-compose.yml" up -d --no-deps --no-build web)

  # Bash holds the output: docker is killed halfway if it writes to a lost connection itself.
  act() {
    if [[ $dry == 1 ]]; then echo "would run on the server: $*"; return; fi
    out=$("$@" 2>&1) || { echo "$out" >&2; return 1; }
    [[ -z $out ]] || echo "$out"
  }
  # Compose can touch only its own project; other apps on the server may be redeployed meanwhile.
  neighbours() {
    docker ps -a --no-trunc --filter label=com.docker.compose.project=backend --format '{{.Names}} {{.ID}}' |
      grep -v '^vocadb_web ' | sort
  }
  serves() { # <image ID>: the container runs this image, is healthy and answers
    for _ in {1..45}; do # Docker leaves "starting" after at most 65 seconds
      state=$(docker inspect -f '{{.Image}} {{.State.Health.Status}}' vocadb_web 2>&1)
      [[ $state == *' starting' ]] || break
      sleep 2
    done
    [[ $state == "$1 healthy" ]] || return 1
    for path in /diva-player/ /backend-api/api/ready; do
      [[ $(curl -s -o /dev/null --max-time 15 -w '%{http_code}' "http://127.0.0.1:8080$path") == 200 ]] || return 1
    done
  }
  finish() {
    code=$?
    trap - EXIT
    trap '' INT TERM HUP
    set +e
    if [[ $switched == 1 ]]; then
      [[ $code != 0 ]] || code=1
      echo 'The release failed. Putting the previous image back.' >&2
      docker tag "$old" diva-player-web:local
      act "${start_web[@]}" >&2
      if serves "$old"; then echo "The previous image runs again: $old_revision" >&2
      else echo "ATTENTION: the previous image does not answer either. Check vocadb_web now." >&2; fi
    fi
    exit "$code"
  }
  trap finish EXIT

  if [[ $dry != 1 ]]; then
    exec 9>"$HOME/.diva-web-release.lock"
    flock -n 9 || fail 'another Web release is running.'
  fi
  old=$(docker inspect -f '{{.Image}}' vocadb_web)
  old_revision=$(docker inspect -f "$label" vocadb_web)
  [[ $old_revision =~ ^[0-9a-f]{40}$ ]] || fail 'the running image has no revision label.'
  if [[ $old_revision == "$sha" ]]; then echo "$sha is already running."; exit 0; fi

  # The compose file comes from this checkout.
  git -C "$repo" diff --quiet HEAD -- backend/docker-compose.yml || fail "$repo has a local change in docker-compose.yml."
  act git -C "$repo" pull -q --ff-only
  if [[ $dry == 1 ]]; then
    new='<loaded image>'
    echo 'would run on the server: docker load'
  else
    git -C "$repo" merge-base --is-ancestor "$sha" HEAD || fail "$repo does not contain $sha."
    new=$(docker load | sed -n 's/^Loaded image ID: //p')
    [[ $new =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'docker load did not name one image.'
    [[ $(docker image inspect -f "{{.Architecture}} $label" "$new") == "arm64 $sha" ]] ||
      fail "the loaded image $new is not the arm64 build of $sha."
  fi

  rollback=diva-player-web:rollback-$(date +%Y%m%d)-${old_revision:0:7}
  act docker tag "$old" "$rollback"
  before=$(neighbours)
  [[ $dry == 1 ]] || switched=1
  act docker tag "$new" diva-player-web:local
  act "${start_web[@]}"
  if [[ $dry != 1 ]]; then
    serves "$new" || fail 'the new container is not healthy or does not answer.'
    [[ $(neighbours) == "$before" ]] || fail 'another container of the project changed.'
    switched=0
    echo "Released $sha. The previous image is $rollback."
  fi

  # Keep the tag made above and the two newest others.
  docker image ls --filter 'reference=diva-player-web:rollback-*' --format '{{.Repository}}:{{.Tag}}' |
    while read -r tag; do
      [[ $tag == "$rollback" ]] || docker image inspect -f "{{.Metadata.LastTagTime}} $tag" "$tag"
    done | sort -r | sed 1,2d | while read -r line; do
      act docker image rm "${line##* }" || echo "Kept, still in use: ${line##* }"
    done
}

dry=0
if [[ ${1:-} == --dry-run ]]; then dry=1; shift; fi
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || fail 'usage: scripts/release-sbc-web.sh [--dry-run] <40-hex commit>'
sha=$1
cd "$(dirname "$0")/.."

git fetch -q origin main
git merge-base --is-ancestor "$sha" origin/main 2>/dev/null || fail "$sha is not on origin/main."

running=$(ssh -n "$host" "docker inspect -f '{{index .Config.Labels \"org.opencontainers.image.revision\"}} {{.State.Health.Status}}' vocadb_web")
if [[ $running == "$sha healthy" ]]; then echo "$sha is already running and healthy."; exit 0; fi
[[ $running != "$sha "* ]] || fail "$sha is already running, but its state is '${running#* }'."
echo "Running now: $running"

# CI of the commit itself, or of a merged pull request with exactly the same files.
passed() { [[ -n $(gh run list -w deploy.yml -c "$1" -s success -L 1 --json databaseId --jq '.[].databaseId') ]]; }
ci_passed() {
  if passed "$sha"; then return; fi
  tree=$(git rev-parse "$sha^{tree}")
  for head in $(gh api "repos/{owner}/{repo}/commits/$sha/pulls" --jq '.[] | select(.merged_at) | .head.sha'); do
    if [[ $(gh api "repos/{owner}/{repo}/git/commits/$head" --jq .tree.sha) == "$tree" ]] && passed "$head"; then return; fi
  done
  return 1
}
ci_passed || fail "CI has not passed for $sha."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive=/dev/null
# Only runs started by hand on main count; a pull request could upload an artifact of the same name.
# Artifacts are kept for 7 days.
run=$(gh run list -w build-sbc-web.yml -e workflow_dispatch -b main -L 50 \
  --json databaseId,displayTitle,status,conclusion,createdAt --jq "[.[] | select((.displayTitle | endswith(\"$sha\"))
    and (.status != \"completed\" or .conclusion == \"success\") and (.createdAt | fromdate) > now - 6 * 86400)][0].databaseId // empty")
if [[ -z $run && $dry == 1 ]]; then
  echo "would run: gh workflow run build-sbc-web.yml --ref main -f revision=$sha, then wait, download and compare SHA-256"
else
  if [[ -z $run ]]; then
    run=$(gh workflow run build-sbc-web.yml --ref main -f "revision=$sha" | sed -nE 's#.*/actions/runs/([0-9]+).*#\1#p')
    [[ -n $run ]] || fail 'the build was started, but gh did not name it. Run this script again in a minute.'
  fi
  echo "Waiting for build $run"
  gh run watch "$run" --exit-status --interval 30 >/dev/null || fail "build $run failed: gh run view $run"
  gh run download "$run" -n "diva-sbc-web-$sha" -D "$work"
  archive=$work/web-image.tar.gz
  sums=$(sed -nE 's/^ +"([a-z.-]+)": "([0-9a-f]{64})",?$/\2  \1/p' "$work/manifest.json")
  grep -q "\"sourceCommit\": \"$sha\"" "$work/manifest.json" && grep -q ' web-image.tar.gz$' <<<"$sums" &&
    (cd "$work" && sha256sum -c --quiet <<<"$sums") || fail 'the downloaded image does not match its manifest.'
fi

# MSYS_NO_PATHCONV: a native Windows ssh would otherwise get the server paths rewritten.
MSYS_NO_PATHCONV=1 ssh -o ServerAliveInterval=15 "$host" \
  "$(declare -f fail remote); remote $sha $dry $(printf %q "$checkout")" <"$archive"
