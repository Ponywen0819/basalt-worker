#!/usr/bin/env bash
# Cross-compile basalt-connect for the six platforms in docs/operations.md §5 into dist/,
# plus SHA256SUMS. Static binaries (CGO off), standard library only.
#
#   ./build.sh                     version from git describe, defaults host/port
#   VERSION=v0.1.0 ./build.sh
#   BASALT_HOST=x.example.com BASALT_PORT=18080 ./build.sh
set -euo pipefail

cd "$(dirname "$0")"

VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
HOST="${BASALT_HOST:-basalt.ponygames.net}"
PORT="${BASALT_PORT:-18080}"

targets=(
  windows/amd64
  windows/arm64
  darwin/arm64
  darwin/amd64
  linux/amd64
  linux/arm64
)

go vet ./...
go test -count=1 ./...

rm -rf dist
mkdir -p dist

ldflags="-s -w -X main.version=${VERSION} -X main.defaultHost=${HOST} -X main.defaultPort=${PORT}"

for t in "${targets[@]}"; do
  os="${t%/*}"
  arch="${t#*/}"
  out="dist/basalt-connect-${os}-${arch}"
  [[ "$os" == windows ]] && out+=".exe"
  echo "build ${out}"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" \
    go build -trimpath -ldflags "$ldflags" -o "$out" .
done

cp opencode.example.json README.md dist/
(cd dist && sha256sum basalt-connect-* opencode.example.json README.md > SHA256SUMS)

echo
echo "version ${VERSION}, host ${HOST}, port ${PORT}"
ls -l dist
