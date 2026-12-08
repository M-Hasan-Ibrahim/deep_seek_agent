#!/usr/bin/env bash
# Runs the Eazen Agent Linux end-to-end suite in Docker (Linux hosts / CI).
# Usage: test/run-linux-tests.sh <base-image> <name>   e.g. kalilinux/kali-rolling kali
# Mocked DeepSeek API and fake keys only. Results: test/out/results-<name>.json
set -euo pipefail
BASE="${1:-kalilinux/kali-rolling}"
NAME="${2:-kali}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$(dirname "$HERE")"
REPO="$(cd "$PKG/../.." && pwd)"
OUT="$HERE/out"
mkdir -p "$OUT/pkg"
chmod 777 "$OUT"

if ! ls "$OUT/pkg"/eazen-agent-[0-9]*.[0-9].tgz >/dev/null 2>&1; then
  (cd "$PKG" && npm pack --pack-destination "$OUT/pkg")
  UP="$(mktemp -d)"
  cp -r "$PKG"/{bin,lib,engine,completions,package.json,README.md,LICENSE,THIRD_PARTY_NOTICES.md,CHANGELOG.md} "$UP"/
  UPV="$(node -e 'const f=process.argv[1];const p=require(f);const v=p.version.split(".").map(Number);v[2]++;p.version=v.join(".");require("fs").writeFileSync(f,JSON.stringify(p,null,2));console.log(p.version)' "$UP/package.json")"
  (cd "$UP" && npm pack --ignore-scripts --pack-destination "$UP" >/dev/null)
  mv "$UP/eazen-agent-$UPV.tgz" "$OUT/pkg/eazen-agent-$UPV-upgradetest.tgz"
  rm -rf "$UP"
fi

TAG="eazen-agent-test:$NAME"
docker build -q --build-arg "BASE=$BASE" -t "$TAG" "$HERE/linux" >/dev/null
docker image inspect "$BASE" --format '{{index .RepoDigests 0}}' || true
MOUNTS=(-v "$OUT/pkg:/work/pkg:ro" -v "$REPO/tests/mock:/work/mock:ro" -v "$HERE/linux:/work/test:ro" -v "$OUT:/work/out")
status=0
docker run --rm -e "DISTRO=$NAME" "${MOUNTS[@]}" "$TAG" node /work/test/e2e.mjs || status=$?
# Root guard: as root without a terminal the agent must refuse to start.
TGZ="$(basename "$(ls "$OUT/pkg"/eazen-agent-[0-9]*.[0-9].tgz | head -1)")"
root_out="$(docker run --rm --user root "${MOUNTS[@]}" "$TAG" sh -c "npm install -g --silent /work/pkg/$TGZ >/dev/null 2>&1; EAZEN_AGENT_API_KEY=sk-mock-root-0000zzzz eazen-agent --run x </dev/null; echo EXIT=\$?" 2>&1 || true)"
if grep -q 'Refusing to start as root' <<<"$root_out" && grep -q 'EXIT=1' <<<"$root_out"; then
  echo "PASS [root] refuses to start as root without a terminal"
else
  echo "FAIL [root] $root_out"; status=1
fi
exit $status
