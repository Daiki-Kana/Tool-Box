#!/usr/bin/env bash
# ==============================================================================
# WebSlideSwitch - Linux 起動スクリプト
# ==============================================================================
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PORT="${PORT:-3000}"
URL="http://localhost:${PORT}"
LOG_FILE="/tmp/webslideswitch.log"

echo "================================================================"
echo "  WebSlideSwitch (Linux) を起動しています..."
echo "================================================================"

# 依存パッケージが未導入の場合はインストール
if [ ! -d "node_modules" ]; then
  echo "[Info] 依存パッケージをインストールしています..."
  npm install
fi

# トレイ常駐モード (--tray)
if [ "${1:-}" = "--tray" ]; then
  nohup python3 "$SCRIPT_DIR/tray_app.py" >/dev/null 2>&1 &
  echo "[Info] タスクバー常駐アプリを起動しました (PID: $!)"
  exit 0
fi

# 既にサーバーが起動している場合はダッシュボードを開く
if curl -sf "http://127.0.0.1:${PORT}/api/info" >/dev/null 2>&1; then
  echo "[Info] 既にサーバーが起動中です: ${URL}"
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 &
  fi
  exit 0
fi

# バックグラウンド起動モード (--bg)
if [ "${1:-}" = "--bg" ]; then
  nohup node server.js >"$LOG_FILE" 2>&1 &
  SERVER_PID=$!
  echo "[Info] バックグラウンドで起動しました (PID: ${SERVER_PID}, Log: ${LOG_FILE})"
  sleep 2
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 &
  fi
  exit 0
fi

# 通常起動: 少し待ってからブラウザを開き、フォアグラウンドでQRコードを表示
if [ "${1:-}" != "--no-open" ] && command -v xdg-open >/dev/null 2>&1; then
  (
    sleep 2
    xdg-open "$URL" >/dev/null 2>&1 || true
  ) &
fi

exec node server.js

