#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
TOKEN_FILE="$DIR/.proxy_token"
PORT="${WNB_PORT:-8765}"
HOST="${WNB_HOST:-127.0.0.1}"

if [[ -n "${WNB_TOKEN:-}" ]]; then
  TOKEN="$WNB_TOKEN"
elif [[ -f "$TOKEN_FILE" ]]; then
  TOKEN="$(cat "$TOKEN_FILE")"
else
  TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
  printf "%s" "$TOKEN" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  echo "初回起動: 新しい認証トークンを生成して $TOKEN_FILE に保存しました。"
fi

echo "=========================================="
echo "  Web Novel Browser Proxy (Plan B)"
echo "=========================================="
echo "  Local URL   : http://${HOST}:${PORT}"
echo "  Proxy Token : ${TOKEN}"
echo ""
echo "  Tailscale HTTPS 公開コマンド例:"
echo "    tailscale serve --bg ${PORT}"
echo "    (App Store 版の場合: /Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg ${PORT})"
echo "=========================================="
echo ""

exec python3 "$DIR/server.py" --host "$HOST" --port "$PORT" --token "$TOKEN"
