#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNTIME_DIR="$HOME/Library/Application Support/web-novel-proxy"
PLIST_NAME="com.tanyeee.web-novel-proxy.plist"
PLIST_DEST="$HOME/Library/LaunchAgents/$PLIST_NAME"
UID_NUM="$(id -u)"

mkdir -p "$RUNTIME_DIR" "$HOME/Library/LaunchAgents"

cp "$SRC_DIR/server.py" "$RUNTIME_DIR/server.py"
cp "$SRC_DIR/start_proxy.sh" "$RUNTIME_DIR/start_proxy.sh"
chmod +x "$RUNTIME_DIR/start_proxy.sh"

if [[ -f "$SRC_DIR/.proxy_token" ]]; then
  cp "$SRC_DIR/.proxy_token" "$RUNTIME_DIR/.proxy_token"
  chmod 600 "$RUNTIME_DIR/.proxy_token"
fi

if [[ ! -x "$RUNTIME_DIR/.venv/bin/python" ]]; then
  echo "仮想環境を準備しています..."
  python3 -m venv "$RUNTIME_DIR/.venv"
  "$RUNTIME_DIR/.venv/bin/pip" install --quiet beautifulsoup4
fi

launchctl bootout "gui/$UID_NUM/$PLIST_NAME" >/dev/null 2>&1 || true
launchctl bootout "gui/$UID_NUM" "$PLIST_DEST" >/dev/null 2>&1 || true

cp "$SRC_DIR/$PLIST_NAME" "$PLIST_DEST"
launchctl bootstrap "gui/$UID_NUM" "$PLIST_DEST"

sleep 2
echo "起動確認:"
curl -s http://127.0.0.1:8765/
echo ""
if [[ -f "$RUNTIME_DIR/.proxy_token" ]]; then
  echo "Proxy Token: $(cat "$RUNTIME_DIR/.proxy_token")"
fi
