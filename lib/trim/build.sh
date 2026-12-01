#!/bin/sh
# Build the optional local WASM helper from already available public Git bytes.
set -eu
umask 077
if [ "$#" -ne 2 ]; then
  printf 'Usage: sh %s /path/to/caveman-git-repo /path/to/new-helper-directory\n' "$0" >&2
  exit 2
fi
upstream=$1
out=$2
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
pin=41d4d9afb04a62a4ced3285326998b44895493b1
work=$(mktemp -d "${TMPDIR:-/tmp}/mahiro-trim-helper.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
mkdir "$work/module" "$work/tmp"
git -C "$upstream" archive -o "$work/source.tar" "$pin" engine/trim2 engine/LICENSE NOTICE
tar -xf "$work/source.tar" -C "$work/module"
cp "$here/helper.go" "$work/module/main.go"
printf 'module github.com/JuliusBrussee/caveman\n\ngo 1.23.0\n' > "$work/module/go.mod"
export GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 GOTOOLCHAIN=local GOTELEMETRY=off GOENV=off GOWORK=off GOPROXY=off GOSUMDB=off
export GOCACHE="$work/cache" GOMODCACHE="$work/modules" GOPATH="$work/gopath" GOTMPDIR="$work/tmp" GOFLAGS=
(cd "$work/module" && go build -mod=readonly -trimpath -buildvcs=false -ldflags='-s -w' -o "$work/trim2.wasm" .)
mkdir -- "$out"
cp "$work/trim2.wasm" "$out/trim2.wasm"
cp "$work/module/engine/LICENSE" "$out/LICENSE-Apache-2.0.txt"
cp "$work/module/NOTICE" "$out/NOTICE-Caveman.txt"
cp "$work/module/engine/trim2/LICENSE-go" "$out/LICENSE-go-derived-math.txt"
cp "$(go env GOROOT)/LICENSE" "$out/LICENSE-Go-runtime.txt"
(cd "$out" && shasum -a 256 trim2.wasm)
