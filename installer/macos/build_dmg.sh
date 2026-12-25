#!/usr/bin/env bash
# ==============================================================================
# WebSlideSwitch macOS (.app / .dmg) ビルドスクリプト
# macOS 環境（GitHub Actions macos-latest または手元 Mac）で実行すること
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${ROOT_DIR}"

APP_NAME="WebSlideSwitch"
APP_BUNDLE="${ROOT_DIR}/dist/${APP_NAME}.app"
DMG_DIR="${ROOT_DIR}/dist-installer"
DMG_STAGING="${ROOT_DIR}/build-stage/dmg"
DMG_PATH="${DMG_DIR}/${APP_NAME}-macOS.dmg"
ICONSET_DIR="${ROOT_DIR}/installer/assets/AppIcon.iconset"
ICNS_PATH="${ROOT_DIR}/installer/assets/app.icns"

echo "[1/5] アイコン生成 (.icns)..."
QT_QPA_PLATFORM=offscreen python3 installer/generate_icons.py
iconutil -c icns "${ICONSET_DIR}" -o "${ICNS_PATH}"

echo "[2/5] PyInstaller で ${APP_NAME}.app をビルド..."
pyinstaller --noconfirm --clean installer/WebSlideSwitch.spec

echo "[3/5] server / node_modules / public / Node.js ランタイムを .app に同梱..."
SERVER_DEST="${APP_BUNDLE}/Contents/Resources/server"
rm -rf "${SERVER_DEST}"
mkdir -p "${SERVER_DEST}/runtime"

cp -R "${ROOT_DIR}/build-stage/server/"* "${SERVER_DEST}/"
chmod +x "${SERVER_DEST}/runtime/node"

# macOS アドホック署名（Apple Silicon で実行できるよう必須）
echo "[4/5] アドホック署名を実行..."
codesign --force --deep --sign - "${APP_BUNDLE}"

echo "[5/5] .dmg を作成..."
rm -rf "${DMG_STAGING}"
mkdir -p "${DMG_STAGING}" "${DMG_DIR}"
cp -R "${APP_BUNDLE}" "${DMG_STAGING}/"
ln -s /Applications "${DMG_STAGING}/Applications"

rm -f "${DMG_PATH}"
hdiutil create \
  -volname "${APP_NAME}" \
  -srcfolder "${DMG_STAGING}" \
  -ov \
  -format UDZO \
  "${DMG_PATH}"

echo "完了: ${DMG_PATH}"
