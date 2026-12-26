#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
TOKEN_FILE="$DIR/.proxy_token"
VENV_DIR="$DIR/.venv"
PORT="${WNB_PORT:-8765}"
HOST="${WNB_HOST:-127.0.0.1}"

PYTHON_BIN="python3"
if ! "$PYTHON_BIN" -c "import bs4" >/dev/null 2>&1; then
  if [[ ! -x "$VENV_DIR/bin/python" ]]; then
    echo "beautifulsoup4 用の仮想環境を作成しています ($VENV_DIR)..."
    python3 -m venv "$VENV_DIR"
    "$VENV_DIR/bin/pip" install --quiet beautifulsoup4
  fi
  PYTHON_BIN="$VENV_DIR/bin/python"
fi

if [[ -n "${WNB_TOKEN:-}" ]]; then
  TOKEN="$WNB_TOKEN"
elif [[ -f "$TOKEN_FILE" ]]; then
  TOKEN="$(cat "$TOKEN_FILE")"
else
  TOKEN="$("$PYTHON_BIN" -c 'import secrets; print(secrets.token_urlsafe(24))')"
  printf "%s" "$TOKEN" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  echo "初回起動: 新しい認証トークンを生成して $TOKEN_FILE に保存しました。"
fi

echo "=========================================="
echo "  Web Novel Browser Proxy (Plan B)"
echo "=========================================="
echo "  Local URL   : http://${HOST}:${PORT}"
echo "  Proxy Token : ${TOKEN}"
echo "=========================================="
echo ""

exec "$PYTHON_BIN" "$DIR/server.py" --host "$HOST" --port "$PORT" --token "$TOKEN"
