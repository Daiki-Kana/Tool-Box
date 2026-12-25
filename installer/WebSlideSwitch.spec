# -*- mode: python ; coding: utf-8 -*-
"""
WebSlideSwitch PyInstaller ビルド設定（Windows / macOS 共用）
"""

import sys
from pathlib import Path

ROOT_DIR = Path(SPECPATH).resolve().parent
ASSETS_DIR = Path(SPECPATH).resolve() / "assets"

IS_WIN = sys.platform == "win32"
IS_MAC = sys.platform == "darwin"

icon_path = None
if IS_WIN and (ASSETS_DIR / "app.ico").exists():
    icon_path = str(ASSETS_DIR / "app.ico")
elif IS_MAC and (ASSETS_DIR / "app.icns").exists():
    icon_path = str(ASSETS_DIR / "app.icns")

a = Analysis(
    [str(ROOT_DIR / "tray_app.py")],
    pathex=[str(ROOT_DIR)],
    binaries=[],
    datas=[],
    hiddenimports=[
        "PySide6.QtSvg",
        "PySide6.QtCore",
        "PySide6.QtGui",
        "PySide6.QtWidgets",
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="WebSlideSwitch",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    icon=icon_path,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="WebSlideSwitch",
)

if IS_MAC:
    app = BUNDLE(
        coll,
        name="WebSlideSwitch.app",
        icon=icon_path,
        bundle_identifier="com.webslideswitch.toolbox",
        info_plist={
            "CFBundleDisplayName": "WebSlideSwitch",
            "CFBundleName": "WebSlideSwitch",
            "CFBundleShortVersionString": "1.0.0",
            "CFBundleVersion": "1.0.0",
            # Dockにアイコンを出さずメニューバー常駐アプリとして動作させる
            "LSUIElement": True,
            "NSHighResolutionCapable": True,
            "NSAppleEventsUsageDescription": "スライド操作のためキーストロークを送信します。",
        },
    )
