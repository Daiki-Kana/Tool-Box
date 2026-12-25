#!/usr/bin/env python3
"""
WebSlideSwitch アプリアイコン生成スクリプト
PySide6 の QPainter のみを使用して Windows (.ico) と macOS (.iconset) を生成する。
"""

import struct
import sys
from pathlib import Path

from PySide6 import QtCore, QtGui


def render_app_icon(size: int) -> QtGui.QImage:
    """トレイアイコンと統一した白黒ミニマルQRシンボルを描画"""
    image = QtGui.QImage(size, size, QtGui.QImage.Format.Format_ARGB32)
    image.fill(QtCore.Qt.GlobalColor.transparent)

    p = QtGui.QPainter(image)
    p.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing)
    scale = size / 64.0

    # 背景プレート（ソリッドブラック角丸）
    p.setPen(QtCore.Qt.PenStyle.NoPen)
    p.setBrush(QtGui.QColor("#111113"))
    p.drawRoundedRect(
        QtCore.QRectF(4 * scale, 4 * scale, 56 * scale, 56 * scale),
        14 * scale,
        14 * scale,
    )

    # ミニマルなQRシンボル（3隅ブロック＋右下ドット）
    p.setBrush(QtGui.QColor("#FFFFFF"))
    p.drawRoundedRect(QtCore.QRectF(14 * scale, 14 * scale, 14 * scale, 14 * scale), 3 * scale, 3 * scale)
    p.drawRoundedRect(QtCore.QRectF(36 * scale, 14 * scale, 14 * scale, 14 * scale), 3 * scale, 3 * scale)
    p.drawRoundedRect(QtCore.QRectF(14 * scale, 36 * scale, 14 * scale, 14 * scale), 3 * scale, 3 * scale)
    p.drawRoundedRect(QtCore.QRectF(36 * scale, 36 * scale, 6 * scale, 6 * scale), 1.5 * scale, 1.5 * scale)

    # アクセントドット
    p.setBrush(QtGui.QColor("#22C55E"))
    p.drawEllipse(QtCore.QRectF(42 * scale, 42 * scale, 12 * scale, 12 * scale))
    p.end()
    return image


def image_to_png_bytes(image: QtGui.QImage) -> bytes:
    buf = QtCore.QBuffer()
    buf.open(QtCore.QIODevice.OpenModeFlag.WriteOnly)
    image.save(buf, "PNG")
    return bytes(buf.data())


def write_windows_ico(out_path: Path):
    """PNG埋め込み形式のマルチサイズ Windows .ico を生成"""
    sizes = [16, 32, 48, 64, 128, 256]
    png_entries = []
    for s in sizes:
        img = render_app_icon(s)
        png_entries.append((s, image_to_png_bytes(img)))

    header = struct.pack("<HHH", 0, 1, len(png_entries))
    offset = 6 + 16 * len(png_entries)
    dir_entries = bytearray()
    data_blob = bytearray()
    for s, data in png_entries:
        dim = 0 if s >= 256 else s
        dir_entries += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset)
        data_blob += data
        offset += len(data)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(header + bytes(dir_entries) + bytes(data_blob))


def write_macos_iconset(iconset_dir: Path):
    """macOS iconutil 用の .iconset ディレクトリに各解像度PNGを出力"""
    iconset_dir.mkdir(parents=True, exist_ok=True)
    specs = [
        ("icon_16x16.png", 16),
        ("icon_16x16@2x.png", 32),
        ("icon_32x32.png", 32),
        ("icon_32x32@2x.png", 64),
        ("icon_128x128.png", 128),
        ("icon_128x128@2x.png", 256),
        ("icon_256x256.png", 256),
        ("icon_256x256@2x.png", 512),
        ("icon_512x512.png", 512),
        ("icon_512x512@2x.png", 1024),
    ]
    for filename, px in specs:
        img = render_app_icon(px)
        (iconset_dir / filename).write_bytes(image_to_png_bytes(img))


def main():
    app = QtGui.QGuiApplication(sys.argv)
    out_dir = Path(__file__).resolve().parent / "assets"
    write_windows_ico(out_dir / "app.ico")
    write_macos_iconset(out_dir / "AppIcon.iconset")
    print(f"Generated icons in {out_dir}")
    app.quit()


if __name__ == "__main__":
    main()
