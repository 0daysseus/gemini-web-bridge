#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
NAME="com.gemini_bridge"
PLUGIN_NAME="gemini-agent"
MARKETPLACE_NAME="gemini-web-bridge"

dirs=("$HOME/.config/google-chrome" "$HOME/.config/chromium" "$HOME/.config/chromium-browser" "$HOME/Library/Application Support/Google/Chrome")
[[ -n "${CHROME_CONFIG:-}" ]] && dirs+=("$CHROME_CONFIG")
for dir in "${dirs[@]}"; do
  f="$dir/NativeMessagingHosts/$NAME.json"
  if [[ -f "$f" ]]; then rm -f "$f"; echo "已删除 $f"; fi
done

bin_link="$HOME/.local/bin/gemini-agent"
if [[ -L "$bin_link" && "$(readlink -f "$bin_link" 2>/dev/null || true)" == "$ROOT/bin/gemini-agent" ]]; then
  rm -f "$bin_link"
  echo "已删除命令链接 $bin_link"
fi

legacy_skill="$HOME/.claude/skills/$PLUGIN_NAME"
if [[ -L "$legacy_skill" && "$(readlink -f "$legacy_skill" 2>/dev/null || true)" == "$ROOT/skills/$PLUGIN_NAME" ]]; then
  rm -f "$legacy_skill"
  echo "已删除旧版 skill 链接 $legacy_skill"
fi

agy_target="$HOME/.gemini/config/plugins/$PLUGIN_NAME"
if [[ -L "$agy_target" && "$(readlink -f "$agy_target" 2>/dev/null || true)" == "$ROOT" ]]; then
  rm -f "$agy_target"
  echo "已删除 Antigravity 插件链接 $agy_target"
elif command -v agy >/dev/null 2>&1 && [[ -d "$agy_target" ]]; then
  agy plugin uninstall "$PLUGIN_NAME" || true
fi

if command -v claude >/dev/null 2>&1; then
  claude plugin uninstall "${PLUGIN_NAME}@${MARKETPLACE_NAME}" 2>/dev/null || true
  claude plugin marketplace remove "$MARKETPLACE_NAME" 2>/dev/null || true
fi

echo "卸载完成。配置与日志目录保留在: $HOME/.config/gemini-web-bridge（如需彻底清理请手动删除）。"
