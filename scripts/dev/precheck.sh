#!/usr/bin/env bash
# Repository machine checks for Paco (.review.json precheck & commitCheck).
# Review orchestration, sharding, and merge gates live in vibe-coding/scripts/review.sh.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
eslint_dir=${PACO_ESLINT_DIR:-$HOME/.cache/paco-eslint}
eslint_install="mkdir -p \"$eslint_dir\" && (cd \"$eslint_dir\" && npm i eslint@9 typescript-eslint eslint-plugin-sonarjs)"

# Complexity limits (scripts/dev/eslint.config.mjs) on the given src/ files.
lint_complexity() {
  local eslint_cfg="scripts/dev/eslint.config.mjs"
  [[ -f $eslint_cfg ]] || eslint_cfg="../../../../scripts/dev/eslint.config.mjs"
  cp -f "$eslint_cfg" "$eslint_dir/eslint.config.mjs"
  "$eslint_dir/node_modules/.bin/eslint" --config "$eslint_dir/eslint.config.mjs" "$@"
}

if [[ ${1:-} == "--commit-check" ]]; then
  branch=$(git symbolic-ref --short -q HEAD || true)
  staged_src=$(git diff --cached --name-only -- 'src/**' || true)
  if [[ -z $staged_src ]]; then
    exit 0
  fi
  if [[ $branch == "main" ]]; then
    echo "[pre-commit] refusing direct src/ commit on 'main'." >&2
    echo "  Switch to a feature or fix branch first: git switch -c dev/<topic>" >&2
    exit 1
  fi
  if ! git diff --quiet -- src; then
    echo "[pre-commit] unstaged changes in src/ detected while committing src/." >&2
    echo "  Stage all src/ edits, run 'npm run build', and stage dist/ together." >&2
    exit 1
  fi
  npm run build --silent
  if ! git diff --quiet -- dist || [[ -n $(git ls-files --others --exclude-standard -- dist) ]]; then
    echo "[pre-commit] dist/ does not match staged src/ after 'npm run build'." >&2
    echo "  Stage updated build artifacts with: git add dist" >&2
    exit 1
  fi
  # The complexity lint used to run only in the full precheck, which agents often skip before
  # committing; run it on the staged .ts files here too.
  staged_ts=$(git diff --cached --diff-filter=d --name-only -- ':(glob)src/**/*.ts')
  if [[ -n $staged_ts ]]; then
    if [[ -f $eslint_dir/node_modules/eslint/bin/eslint.js ]]; then
      # shellcheck disable=SC2086
      lint_complexity $staged_ts || { echo "[pre-commit] complexity lint failed: split the flagged functions." >&2; exit 1; }
    else
      echo "[pre-commit] complexity lint skipped: eslint not installed in $eslint_dir (npm run precheck requires it; install with: $eslint_install)" >&2
    fi
  fi
  exit 0
fi

run_with_timeout() {
  local limit=$1 pid watcher rc=0; shift
  "$@" & pid=$!
  ( sleep "$limit" && kill -TERM "$pid" 2>/dev/null && sleep 2 && kill -KILL "$pid" 2>/dev/null ) & watcher=$!
  wait "$pid" 2>/dev/null || rc=$?
  kill -TERM "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  return "$rc"
}

if [[ -d ../before/.git ]]; then
  # Review layout with an exported base next to the frozen head.
  base_ref=$(git -C ../before write-tree)
  head_ref=$(git write-tree)
  ub_base=(--base-dir ../before)
elif ! git rev-parse -q --verify HEAD >/dev/null && [[ -f $(git rev-parse --git-dir)/objects/info/alternates ]]; then
  # Review snapshot (.dev/reviews/<id>/repo): no branches and an unborn HEAD; the index holds the
  # frozen head and the objects come from the parent repository, where the base ref resolves.
  parent_git=$(dirname "$(head -n 1 "$(git rev-parse --git-dir)/objects/info/alternates")")
  base_ref=$(git --git-dir="$parent_git" rev-parse --verify "${1:-main}^{commit}")
  head_ref=$(git write-tree)
  ub_base=(--base-ref "$base_ref")
else
  base_ref=${1:-main}
  head_ref=${2:-HEAD}
  ub_base=(--base-ref "$base_ref")
fi
# No `|| true`: a base or head git cannot resolve stops the precheck instead of reading as "no
# changed files", which would skip the complexity lint and the ub gate.
changed() { git diff --diff-filter=d --name-only "$base_ref" "$head_ref" -- "$@"; }
changed_ts=$(changed ':(glob)src/**/*.ts')
changed_checked=$(changed ':(glob)src/**/*.ts' ':(glob)test/**/*.mjs')

npm run build
git diff --exit-code -- dist
npx tsc -p tsconfig.json --noEmit --noUnusedLocals --noUnusedParameters
node scripts/model-snapshot.mjs --diff test/snapshots/model-visible.json

if [[ -n $changed_ts ]]; then
  if [[ ! -f $eslint_dir/node_modules/eslint/bin/eslint.js ]]; then
    echo "precheck.sh: eslint not found in $eslint_dir; install with: $eslint_install" >&2
    exit 1
  fi
  # shellcheck disable=SC2086
  lint_complexity $changed_ts
fi

if [[ -n $changed_checked ]]; then
  # shellcheck disable=SC2086
  node "$script_dir/ub-gate.mjs" "${ub_base[@]}" $changed_checked
fi

t0=$(date +%s)
# The profile takes the real HOME with symlinks resolved; sandbox rules match resolved paths only.
# shellcheck disable=SC2086
( unset PI_OFFLINE && run_with_timeout "${PACO_TEST_SUITE_TIMEOUT:-600}" \
  sandbox-exec -D REAL_HOME="$(cd "$HOME" && pwd -P)" -f "$script_dir/test-sandbox.sb" \
  node --test --test-timeout="${PACO_TEST_TIMEOUT:-60000}" ${PACO_TEST_GLOB:-test/*.test.mjs} )
elapsed=$(( $(date +%s) - t0 ))
echo "full suite elapsed: ${elapsed}s"
if (( elapsed > 240 )); then
  echo "WARNING: full suite took ${elapsed}s (>240s)"
fi
