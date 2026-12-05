#!/usr/bin/env bash
# Periodic code-smell scan (end of a stage or before a simplification pass; not part of precheck).
# Runs in the current checkout and writes one report per tool to .dev/simplify/<date>/.
#   scripts/dev/smell-scan.sh
# Targets: knip reports no new unused export, jscpd no new large duplicate, madge no runtime cycle.
# knip sees tests importing dist/: to judge exports used only by tests, rerun it on a temporary copy
# with `dist/` replaced by `src/` in test/.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
out=.dev/simplify/$(date +%Y-%m-%d)
mkdir -p "$out"
status=0
scan() {
  local name=$1; shift
  printf '== %s\n' "$name"
  if "$@" >"$out/$name.txt" 2>&1; then echo "   clean ($out/$name.txt)"; else echo "   findings ($out/$name.txt)"; status=1; fi
}
scan unused-symbols npx tsc -p tsconfig.json --noEmit --noUnusedLocals --noUnusedParameters
scan knip npx --yes knip@5
scan jscpd npx --yes jscpd@4 src --min-lines 8 --min-tokens 60 --threshold 0
scan madge npx --yes madge@8 --circular --extensions ts --ts-config tsconfig.json src
exit "$status"
