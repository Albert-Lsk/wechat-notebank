#!/usr/bin/env bash
# 从真实 GitHub Release 地址下载资产，校验 SHA-256，再装进临时 HOME 跑一遍版本、setup 和 doctor。
# 用法：bash scripts/verify-release.sh v0.5.0
set -euo pipefail

tag="$1"
asset="wechat-notebank-${tag#v}.tgz"
base="https://github.com/Albert-Lsk/wechat-notebank/releases/download/$tag"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"

for file in "$asset" "$asset.sha256"; do
  curl -fsSLO --retry 3 --retry-all-errors "$base/$file"
done
shasum -a 256 -c "$asset.sha256"

export HOME="$work/home"
mkdir -p "$HOME"
npm install -g --prefix "$HOME/.local" "./$asset"
cli="$HOME/.local/bin/alskai-notebank"
[[ "$("$cli" --version)" == "${tag#v}" ]]
"$cli" setup --agents codex,claude --dry-run --json
"$cli" setup --agents codex,claude --json
"$cli" doctor --json
