#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
HOST_PATH="$ROOT/host/native-host.js"
BIN_PATH="$ROOT/bin/gemini-agent"
EXT_ID="oljmjcbgfjjdjcfdakkkpjhbbjnhdaba"
NAME="com.gemini_bridge"
PLUGIN_NAME="gemini-agent"
MARKETPLACE_NAME="gemini-web-bridge"

INSTALL_BRIDGE=1
INSTALL_PLUGINS=1
LINK_AGY=0

usage() {
  cat <<EOF
用法: ./install.sh [选项]

默认安装 Chrome Native Messaging Host、~/.local/bin/gemini-agent 命令，
并自动检测安装 Antigravity 与 Claude Code 插件。

选项:
  --no-plugins     仅安装 Native Messaging Host 与 gemini-agent 命令
  --plugins-only   仅安装 Antigravity / Claude Code 插件
  --link-agy       Antigravity 使用符号链接安装插件（适合本地开发，修改立即生效）
  -h, --help       显示本帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-plugins)   INSTALL_PLUGINS=0 ;;
    --plugins-only) INSTALL_BRIDGE=0 ;;
    --link-agy)     LINK_AGY=1 ;;
    -h|--help)      usage; exit 0 ;;
    *) echo "未知选项: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

if [[ "$INSTALL_BRIDGE" -eq 1 ]]; then
  command -v node >/dev/null || { echo "需要 node，但没找到" >&2; exit 1; }
  [[ -f "$HOST_PATH" ]] || { echo "找不到 $HOST_PATH" >&2; exit 1; }
  [[ -f "$BIN_PATH" ]] || { echo "找不到 $BIN_PATH" >&2; exit 1; }
  chmod +x "$HOST_PATH" "$BIN_PATH"

  dirs=()
  [[ -n "${CHROME_CONFIG:-}" ]] && dirs+=("$CHROME_CONFIG")
  [[ -d "$HOME/.config/google-chrome" ]] && dirs+=("$HOME/.config/google-chrome")
  [[ -d "$HOME/.config/chromium" ]] && dirs+=("$HOME/.config/chromium")
  [[ -d "$HOME/.config/chromium-browser" ]] && dirs+=("$HOME/.config/chromium-browser")
  [[ -d "$HOME/Library/Application Support/Google/Chrome" ]] && dirs+=("$HOME/Library/Application Support/Google/Chrome")
  if [ "${#dirs[@]}" -eq 0 ]; then
    mkdir -p "$HOME/.config/google-chrome"
    dirs+=("$HOME/.config/google-chrome")
  fi

  for dir in "${dirs[@]}"; do
    mkdir -p "$dir/NativeMessagingHosts"
    target="$dir/NativeMessagingHosts/$NAME.json"
    printf '{\n  "name": "%s",\n  "description": "Gemini web bridge (OpenAI-compatible local API)",\n  "path": "%s",\n  "type": "stdio",\n  "allowed_origins": ["chrome-extension://%s/"]\n}\n' \
      "$NAME" "$HOST_PATH" "$EXT_ID" > "$target"
    echo "已安装 native host manifest: $target"
  done

  mkdir -p "$HOME/.config/gemini-web-bridge" "$HOME/.local/bin"
  ln -sfn "$BIN_PATH" "$HOME/.local/bin/gemini-agent"
  echo "已链接命令: $HOME/.local/bin/gemini-agent -> $BIN_PATH"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo "提示: $HOME/.local/bin 不在当前 PATH 中，请将其加入 shell 配置。" ;;
  esac
fi

if [[ "$INSTALL_PLUGINS" -eq 1 ]]; then
  installed_any=0

  # Antigravity plugin
  if [[ "$LINK_AGY" -eq 1 ]]; then
    mkdir -p "$HOME/.gemini/config/plugins"
    target="$HOME/.gemini/config/plugins/$PLUGIN_NAME"
    if [[ -d "$target" && ! -L "$target" ]]; then
      echo "跳过 Antigravity 符号链接：$target 已是普通目录（如需改用链接请先执行 agy plugin uninstall $PLUGIN_NAME）" >&2
    else
      ln -sfn "$ROOT" "$target"
      echo "已链接 Antigravity 插件: $target -> $ROOT"
      installed_any=1
    fi
  elif command -v agy >/dev/null 2>&1; then
    if agy plugin install "$ROOT"; then
      echo "已安装 Antigravity 插件: $PLUGIN_NAME"
      installed_any=1
    else
      echo "警告: agy plugin install 失败，可手动执行: agy plugin install \"$ROOT\"" >&2
    fi
  elif [[ -d "$HOME/.gemini/config" ]]; then
    mkdir -p "$HOME/.gemini/config/plugins"
    ln -sfn "$ROOT" "$HOME/.gemini/config/plugins/$PLUGIN_NAME"
    echo "已链接 Antigravity 插件: $HOME/.gemini/config/plugins/$PLUGIN_NAME -> $ROOT"
    installed_any=1
  else
    echo "未检测到 Antigravity（agy），跳过 Antigravity 插件安装。"
  fi

  # Claude Code plugin
  if command -v claude >/dev/null 2>&1; then
    if claude plugin marketplace add "$ROOT" && claude plugin install "${PLUGIN_NAME}@${MARKETPLACE_NAME}"; then
      echo "已安装 Claude Code 插件: ${PLUGIN_NAME}@${MARKETPLACE_NAME}"
      installed_any=1
    else
      echo "警告: Claude Code 插件安装失败，可手动执行:" >&2
      echo "  claude plugin marketplace add \"$ROOT\"" >&2
      echo "  claude plugin install ${PLUGIN_NAME}@${MARKETPLACE_NAME}" >&2
    fi
  else
    echo "未检测到 Claude Code（claude），跳过 Claude Code 插件安装。"
  fi

  # 清理旧版 install.sh 留下的独立 skill 链接，避免与插件重复加载
  legacy_skill="$HOME/.claude/skills/$PLUGIN_NAME"
  if [[ "$installed_any" -eq 1 && -L "$legacy_skill" ]]; then
    if [[ "$(readlink -f "$legacy_skill" 2>/dev/null || true)" == "$ROOT/skills/$PLUGIN_NAME" ]]; then
      rm -f "$legacy_skill"
      echo "已清理旧版独立 skill 链接: $legacy_skill（现由插件提供）"
    fi
  fi
fi

if [[ "$INSTALL_BRIDGE" -eq 1 ]]; then
  echo
  echo "下一步："
  echo "1. 打开 chrome://extensions，开启「开发者模式」，点击「加载已解压的扩展程序」，选择："
  echo "     $ROOT/extension"
  echo "   确认扩展 ID 为: $EXT_ID"
  echo "2. 完全退出并重启 Chrome（native host manifest 仅在 Chrome 启动时加载）。"
  echo "3. 点击扩展图标确认显示「已连接」，并验证：curl -s http://127.0.0.1:8317/health"
fi
