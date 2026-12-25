#!/usr/bin/env python3
# ==============================================================================
# WebSlideSwitch - KDE / Linux タスクバー（システムトレイ）常駐アプリ
# バックグラウンドで server.js を管理し、QRコードと接続状況のみを最小表示
# ==============================================================================

import base64
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

from PySide6 import QtCore, QtGui, QtSvg, QtWidgets

def resolve_base_dir() -> Path:
    """通常実行および PyInstaller 同梱（Windows / macOS .app）時の server.js 配置先を解決する"""
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        candidates = [
            exe_dir / "server",
            exe_dir.parent / "Resources" / "server",  # macOS .app/Contents/Resources/server
            exe_dir,
        ]
        for cand in candidates:
            if (cand / "server.js").exists():
                return cand
        return exe_dir
    return Path(__file__).resolve().parent


IS_WIN = sys.platform == "win32"
IS_MAC = sys.platform == "darwin"
IS_LINUX = sys.platform.startswith("linux")

BASE_DIR = resolve_base_dir()
PORT = int(os.environ.get("PORT", "3000"))
API_BASE = f"http://127.0.0.1:{PORT}"
TEMP_DIR = Path(tempfile.gettempdir())
LOG_PATH = TEMP_DIR / "webslideswitch.log"

# モノトーン・アイコンファースト用 SVG 定義
SVG_CLOSE = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>"""
SVG_CLOUD = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>"""
SVG_WIFI = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>"""
SVG_REFRESH = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>"""
SVG_COPY = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>"""
SVG_CHECK = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>"""
SVG_PHONE = """<svg viewBox="0 0 24 24" fill="none" stroke="COLOR" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>"""


def render_svg_icon(svg_template: str, color: str, size: int = 18) -> QtGui.QIcon:
    """SVG文字列を指定色・サイズでQIconへレンダリング"""
    svg_bytes = svg_template.replace("COLOR", color).encode("utf-8")
    renderer = QtSvg.QSvgRenderer(QtCore.QByteArray(svg_bytes))
    pixmap = QtGui.QPixmap(size, size)
    pixmap.fill(QtCore.Qt.GlobalColor.transparent)
    painter = QtGui.QPainter(pixmap)
    renderer.render(painter)
    painter.end()
    return QtGui.QIcon(pixmap)


def render_status_dot(color: str, size: int = 8) -> QtGui.QPixmap:
    """高DPI環境でも歪まない真円のステータスドットを描画"""
    scale = 2
    px = size * scale
    pixmap = QtGui.QPixmap(px, px)
    pixmap.fill(QtCore.Qt.GlobalColor.transparent)
    p = QtGui.QPainter(pixmap)
    p.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing)
    p.setPen(QtCore.Qt.PenStyle.NoPen)
    p.setBrush(QtGui.QColor(color))
    p.drawEllipse(1, 1, px - 2, px - 2)
    p.end()
    pixmap.setDevicePixelRatio(scale)
    return pixmap


def create_tray_icon(connected: bool, server_ready: bool) -> QtGui.QIcon:
    """タスクバー用のミニマルなQR/接続アイコンを動的生成"""
    size = 64
    pixmap = QtGui.QPixmap(size, size)
    pixmap.fill(QtCore.Qt.GlobalColor.transparent)
    p = QtGui.QPainter(pixmap)
    p.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing)

    # 背景プレート（黒またはダークグレー）
    bg = QtGui.QColor("#111113") if server_ready else QtGui.QColor("#52525B")
    p.setPen(QtCore.Qt.PenStyle.NoPen)
    p.setBrush(bg)
    p.drawRoundedRect(4, 4, 56, 56, 14, 14)

    # ミニマルなQRシンボル（3隅のドット＋右下ブロック）
    fg = QtGui.QColor("#FFFFFF")
    p.setBrush(fg)
    p.drawRoundedRect(14, 14, 14, 14, 3, 3)
    p.drawRoundedRect(36, 14, 14, 14, 3, 3)
    p.drawRoundedRect(14, 36, 14, 14, 3, 3)
    p.drawRoundedRect(36, 36, 6, 6, 1.5, 1.5)

    # 接続状態インジケーター（スマホ接続中は緑ドット）
    dot_color = QtGui.QColor("#22C55E") if connected else QtGui.QColor("#A1A1AA")
    p.setBrush(dot_color)
    p.drawEllipse(42, 42, 12, 12)
    p.end()
    return QtGui.QIcon(pixmap)


class ServerPoller(QtCore.QObject):
    """UIスレッドをブロックせずにバックエンド状態を定期取得するワーカー"""
    info_updated = QtCore.Signal(dict)
    tunnel_refreshed = QtCore.Signal(dict)

    def __init__(self):
        super().__init__()
        self._busy = False

    def fetch_info(self):
        if self._busy:
            return
        self._busy = True

        def _worker():
            try:
                req = urllib.request.Request(f"{API_BASE}/api/info", method="GET")
                with urllib.request.urlopen(req, timeout=2.0) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    data["_online"] = True
                    self.info_updated.emit(data)
            except Exception:
                self.info_updated.emit({"_online": False})
            finally:
                self._busy = False

        threading.Thread(target=_worker, daemon=True).start()

    def refresh_tunnel(self):
        def _worker():
            try:
                req = urllib.request.Request(f"{API_BASE}/api/refresh-tunnel", method="POST")
                with urllib.request.urlopen(req, timeout=25.0) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    self.tunnel_refreshed.emit(data)
            except Exception:
                self.tunnel_refreshed.emit({})
            finally:
                self.fetch_info()

        threading.Thread(target=_worker, daemon=True).start()


class TrayPopupWindow(QtWidgets.QWidget):
    """QRコードと接続状況のみを表示する完全ボーダーレス小窓"""

    def __init__(self, poller: ServerPoller):
        super().__init__()
        self.poller = poller
        self.active_tab = "tunnel"
        self.latest_info = {}
        self._cached_qr_url = ""
        self._cached_qr_pixmap = None

        # KWin(Linux X11)等のタスクバー管理対象から除外するため Linux のみ BypassWindowManagerHint を併用
        flags = (
            QtCore.Qt.WindowType.FramelessWindowHint
            | QtCore.Qt.WindowType.Tool
            | QtCore.Qt.WindowType.WindowStaysOnTopHint
        )
        if IS_LINUX:
            flags |= QtCore.Qt.WindowType.BypassWindowManagerHint
        self.setWindowFlags(flags)
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setFixedWidth(308)

        self._build_ui()

    def _build_ui(self):
        outer = QtWidgets.QVBoxLayout(self)
        outer.setContentsMargins(10, 10, 10, 10)

        self.card = QtWidgets.QFrame()
        self.card.setObjectName("MainCard")
        shadow = QtWidgets.QGraphicsDropShadowEffect(self.card)
        shadow.setBlurRadius(24)
        shadow.setOffset(0, 6)
        shadow.setColor(QtGui.QColor(0, 0, 0, 45))
        self.card.setGraphicsEffect(shadow)

        layout = QtWidgets.QVBoxLayout(self.card)
        layout.setContentsMargins(18, 16, 18, 18)
        layout.setSpacing(14)

        # 1. 上部ヘッダ（接続状況ピル ＋ 閉じるボタン）
        head = QtWidgets.QHBoxLayout()
        head.setContentsMargins(0, 0, 0, 0)

        self.status_pill = QtWidgets.QFrame()
        self.status_pill.setObjectName("StatusPill")
        pill_layout = QtWidgets.QHBoxLayout(self.status_pill)
        pill_layout.setContentsMargins(10, 6, 12, 6)
        pill_layout.setSpacing(7)

        self.status_dot = QtWidgets.QLabel()
        self.status_dot.setFixedSize(10, 10)
        self.status_dot.setAlignment(QtCore.Qt.AlignmentFlag.AlignCenter)
        self.status_dot.setStyleSheet("background: transparent; border: none;")
        self.status_dot.setPixmap(render_status_dot("#A1A1AA", 8))

        self.phone_icon = QtWidgets.QLabel()
        self.phone_icon.setPixmap(render_svg_icon(SVG_PHONE, "#18181B", 15).pixmap(15, 15))
        self.phone_icon.setStyleSheet("background: transparent; border: none;")

        self.status_label = QtWidgets.QLabel("Waiting")
        self.status_label.setStyleSheet("color: #18181B; font-size: 12px; font-weight: 600; background: transparent; border: none;")

        pill_layout.addWidget(self.status_dot)
        pill_layout.addWidget(self.phone_icon)
        pill_layout.addWidget(self.status_label)

        self.btn_close = QtWidgets.QPushButton()
        self.btn_close.setObjectName("IconBtn")
        self.btn_close.setFixedSize(32, 32)
        self.btn_close.setIcon(render_svg_icon(SVG_CLOSE, "#18181B", 16))
        self.btn_close.setCursor(QtCore.Qt.CursorShape.PointingHandCursor)
        self.btn_close.clicked.connect(self.hide)

        head.addWidget(self.status_pill)
        head.addStretch()
        head.addWidget(self.btn_close)
        layout.addLayout(head)

        # 2. QR コード表示エリア（Cloudflare トンネル専用）
        qr_wrap = QtWidgets.QFrame()
        qr_wrap.setObjectName("QrWrap")
        qr_layout = QtWidgets.QVBoxLayout(qr_wrap)
        qr_layout.setContentsMargins(12, 12, 12, 12)
        qr_layout.setAlignment(QtCore.Qt.AlignmentFlag.AlignCenter)

        self.qr_label = QtWidgets.QLabel("...")
        self.qr_label.setFixedSize(210, 210)
        self.qr_label.setAlignment(QtCore.Qt.AlignmentFlag.AlignCenter)
        self.qr_label.setStyleSheet("color: #71717A; font-size: 13px; background: #FFFFFF; border: none;")
        qr_layout.addWidget(self.qr_label)
        layout.addWidget(qr_wrap)

        # 4. 下部 URL ＆ アクションバー
        url_bar = QtWidgets.QFrame()
        url_bar.setObjectName("UrlBar")
        url_layout = QtWidgets.QHBoxLayout(url_bar)
        url_layout.setContentsMargins(10, 4, 4, 4)
        url_layout.setSpacing(4)

        self.url_label = QtWidgets.QLabel("--")
        self.url_label.setStyleSheet("color: #18181B; font-family: monospace; font-size: 11px; background: transparent; border: none;")
        self.url_label.setMinimumWidth(140)

        self.btn_refresh = QtWidgets.QPushButton()
        self.btn_refresh.setObjectName("IconBtn")
        self.btn_refresh.setFixedSize(30, 30)
        self.btn_refresh.setIcon(render_svg_icon(SVG_REFRESH, "#18181B", 14))
        self.btn_refresh.setCursor(QtCore.Qt.CursorShape.PointingHandCursor)
        self.btn_refresh.clicked.connect(self._on_refresh_clicked)

        self.btn_copy = QtWidgets.QPushButton()
        self.btn_copy.setObjectName("IconBtn")
        self.btn_copy.setFixedSize(30, 30)
        self.btn_copy.setIcon(render_svg_icon(SVG_COPY, "#18181B", 14))
        self.btn_copy.setCursor(QtCore.Qt.CursorShape.PointingHandCursor)
        self.btn_copy.clicked.connect(self._on_copy_clicked)

        url_layout.addWidget(self.url_label, 1)
        url_layout.addWidget(self.btn_refresh)
        url_layout.addWidget(self.btn_copy)
        layout.addWidget(url_bar)

        outer.addWidget(self.card)

        # 完全ボーダーレス＆モノトーンスタイル
        self.setStyleSheet("""
            #MainCard {
                background: #FFFFFF;
                border: none;
                border-radius: 20px;
            }
            #StatusPill {
                background: #F4F4F5;
                border: none;
                border-radius: 14px;
            }
            #TabBar {
                background: #F4F4F5;
                border: none;
                border-radius: 12px;
            }
            #TabBtn {
                background: transparent;
                border: none;
                border-radius: 9px;
            }
            #TabBtn:checked {
                background: #18181B;
            }
            #QrWrap {
                background: #FFFFFF;
                border: none;
                border-radius: 14px;
            }
            #UrlBar {
                background: #F4F4F5;
                border: none;
                border-radius: 10px;
            }
            #IconBtn {
                background: transparent;
                border: none;
                border-radius: 8px;
            }
            #IconBtn:hover {
                background: #E4E4E7;
            }
        """)

    def _on_refresh_clicked(self):
        self.btn_refresh.setEnabled(False)
        self.qr_label.setPixmap(QtGui.QPixmap())
        self.qr_label.setText("...")
        self.poller.refresh_tunnel()
        QtCore.QTimer.singleShot(3000, lambda: self.btn_refresh.setEnabled(True))

    def _on_copy_clicked(self):
        url = self._current_url()
        if not url:
            return
        QtWidgets.QApplication.clipboard().setText(url)
        self.btn_copy.setIcon(render_svg_icon(SVG_CHECK, "#16A34A", 15))
        QtCore.QTimer.singleShot(1400, lambda: self.btn_copy.setIcon(render_svg_icon(SVG_COPY, "#18181B", 14)))

    def _current_url(self) -> str:
        if not self.latest_info.get("_online"):
            return ""
        return self.latest_info.get("tunnelRemoteUrl") or ""

    def update_info(self, info: dict):
        self.latest_info = info
        if self.isVisible():
            self.render_info()

    def render_info(self):
        online = bool(self.latest_info.get("_online"))
        if not online:
            err_msg = self.latest_info.get("_error") or ""
            self.status_dot.setPixmap(render_status_dot("#A1A1AA", 8))
            self.status_label.setText("Error" if err_msg else "Offline")
            self.qr_label.setPixmap(QtGui.QPixmap())
            self.qr_label.setText(err_msg if err_msg else "Starting...")
            self.url_label.setText("--")
            return

        mobile_count = int(self.latest_info.get("mobileCount") or 0)
        if mobile_count > 0:
            self.status_dot.setPixmap(render_status_dot("#22C55E", 8))
            self.status_label.setText(f"Connected ({mobile_count})")
        else:
            self.status_dot.setPixmap(render_status_dot("#18181B", 8))
            self.status_label.setText("Waiting")

        qr_data_url = self.latest_info.get("tunnelQrDataUrl") or ""
        url = self.latest_info.get("tunnelRemoteUrl") or ""
        if not qr_data_url:
            tunnel_err = self.latest_info.get("tunnelError") or ""
            # トンネル開通待ち または レートリミット待機表示
            self.qr_label.setPixmap(QtGui.QPixmap())
            self.qr_label.setText(tunnel_err if tunnel_err else "Connecting Tunnel...")
            self.url_label.setText("--")
            return

        metrics = self.url_label.fontMetrics()
        self.url_label.setText(metrics.elidedText(url or "--", QtCore.Qt.TextElideMode.ElideMiddle, 175))

        if qr_data_url == self._cached_qr_url and self._cached_qr_pixmap is not None:
            self.qr_label.setPixmap(self._cached_qr_pixmap)
        elif qr_data_url.startswith("data:image/png;base64,"):
            b64 = qr_data_url.split(",", 1)[1]
            pixmap = QtGui.QPixmap()
            if pixmap.loadFromData(base64.b64decode(b64), "PNG"):
                scaled = pixmap.scaled(
                    210, 210,
                    QtCore.Qt.AspectRatioMode.KeepAspectRatio,
                    QtCore.Qt.TransformationMode.SmoothTransformation,
                )
                self._cached_qr_url = qr_data_url
                self._cached_qr_pixmap = scaled
                self.qr_label.setPixmap(scaled)

    def show_near_cursor_or_corner(self):
        self.render_info()
        screen = QtGui.QGuiApplication.screenAt(QtGui.QCursor.pos()) or QtGui.QGuiApplication.primaryScreen()
        geo = screen.availableGeometry()
        self.adjustSize()
        # 画面中央（利用可能領域基準）に配置
        x = geo.x() + (geo.width() - self.width()) // 2
        y = geo.y() + (geo.height() - self.height()) // 2
        self.move(x, y)
        self.show()
        self.raise_()
        self.activateWindow()

    def keyPressEvent(self, event: QtGui.QKeyEvent):
        if event.key() == QtCore.Qt.Key.Key_Escape:
            self.hide()
        else:
            super().keyPressEvent(event)


class CameraPipWindow(QtWidgets.QWidget):
    """スマホからのライブカメラ映像をPC画面右下に最前面表示するボーダーレスPiP小窓"""
    frame_ready = QtCore.Signal()
    closed_by_user = QtCore.Signal()

    DEFAULT_WIDTH = 560
    DEFAULT_HEIGHT = 360
    MIN_WIDTH = 320
    MIN_HEIGHT = 210
    SCREEN_MARGIN = 20

    def __init__(self):
        super().__init__()
        self._running = False
        self._drag_offset = None
        self._positioned = False
        # 最新1フレームのみ保持し、描画キューの遅延蓄積を防止する
        self._frame_lock = threading.Lock()
        self._latest_jpeg = None
        self._render_scheduled = False

        # KWin(Linux X11)等のタスクバー管理対象から除外するため Linux のみ BypassWindowManagerHint を併用
        flags = (
            QtCore.Qt.WindowType.FramelessWindowHint
            | QtCore.Qt.WindowType.Tool
            | QtCore.Qt.WindowType.WindowStaysOnTopHint
        )
        if IS_LINUX:
            flags |= QtCore.Qt.WindowType.BypassWindowManagerHint
        self.setWindowFlags(flags)
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_TranslucentBackground, True)

        root = QtWidgets.QVBoxLayout(self)
        root.setContentsMargins(0, 0, 0, 0)

        self.card = QtWidgets.QFrame()
        self.card.setObjectName("PipCard")
        self.card.setStyleSheet(
            """
            #PipCard {
                background-color: #111113;
                border: none;
                border-radius: 16px;
            }
            #PipCloseBtn {
                background-color: rgba(17, 17, 19, 0.72);
                border: none;
                border-radius: 16px;
            }
            #PipCloseBtn:hover {
                background-color: rgba(24, 24, 27, 0.92);
            }
            """
        )

        self.video_label = QtWidgets.QLabel(self.card)
        self.video_label.setAlignment(QtCore.Qt.AlignmentFlag.AlignCenter)
        self.video_label.setText("Connecting Camera...")
        self.video_label.setStyleSheet("color: #A1A1AA; font-size: 13px; background: transparent; border: none;")

        self.btn_close = QtWidgets.QPushButton(self.card)
        self.btn_close.setObjectName("PipCloseBtn")
        self.btn_close.setFixedSize(32, 32)
        self.btn_close.setIcon(render_svg_icon(SVG_CLOSE, "#FFFFFF", 16))
        self.btn_close.setCursor(QtCore.Qt.CursorShape.PointingHandCursor)
        self.btn_close.clicked.connect(self._on_close_clicked)

        root.addWidget(self.card)
        self._apply_window_geometry(reset_position=True)
        self.frame_ready.connect(self._render_latest_frame)

    def _compute_pip_size(self, screen: QtGui.QScreen | None) -> tuple[int, int]:
        """画面サイズに応じて大きめ（最大560x360）のPiPサイズを算出する"""
        if not screen:
            return self.DEFAULT_WIDTH, self.DEFAULT_HEIGHT
        geo = screen.availableGeometry()
        w = min(self.DEFAULT_WIDTH, max(self.MIN_WIDTH, int(geo.width() * 0.45)))
        h = min(self.DEFAULT_HEIGHT, max(self.MIN_HEIGHT, int(geo.height() * 0.50)))
        return w, h

    def _apply_window_geometry(self, reset_position: bool = False):
        """PiPウィンドウのサイズ・子要素配置を更新し、必要に応じて右下へ配置する"""
        screen = self.screen() or QtGui.QGuiApplication.primaryScreen()
        w, h = self._compute_pip_size(screen)
        self.setFixedSize(w, h)
        self.video_label.setGeometry(0, 0, w, h)
        self.btn_close.move(w - self.btn_close.width() - 10, 10)
        if reset_position and screen:
            geo = screen.availableGeometry()
            # 右下にマージンを取って配置（right()/bottom()は1px小さいためwidth()/height()で算出）
            x = geo.x() + geo.width() - w - self.SCREEN_MARGIN
            y = geo.y() + geo.height() - h - self.SCREEN_MARGIN
            self.move(x, y)

    def _on_close_clicked(self):
        self.stop_stream()
        self.closed_by_user.emit()

    def start_stream(self):
        if not self._positioned:
            self._apply_window_geometry(reset_position=True)
            self._positioned = True

        self.show()
        self.raise_()
        if self._running:
            return
        self._running = True
        threading.Thread(target=self._stream_loop, daemon=True).start()

    def stop_stream(self):
        self._running = False
        self._positioned = False
        with self._frame_lock:
            self._latest_jpeg = None
            self._render_scheduled = False
        self.hide()
        self.video_label.setPixmap(QtGui.QPixmap())
        self.video_label.setText("Connecting Camera...")

    def _enqueue_latest_frame(self, jpeg: bytes):
        should_emit = False
        with self._frame_lock:
            self._latest_jpeg = jpeg
            if not self._render_scheduled:
                self._render_scheduled = True
                should_emit = True
        if should_emit:
            self.frame_ready.emit()

    def _stream_loop(self):
        while self._running:
            try:
                req = urllib.request.Request(f"{API_BASE}/api/camera-stream", method="GET")
                with urllib.request.urlopen(req, timeout=10.0) as resp:
                    buf = b""
                    while self._running:
                        chunk = resp.read(32768)
                        if not chunk:
                            break
                        buf += chunk
                        latest_in_chunk = None
                        while True:
                            start = buf.find(b"\xff\xd8")
                            if start == -1:
                                if len(buf) > 131072:
                                    buf = buf[-1024:]
                                break
                            end = buf.find(b"\xff\xd9", start + 2)
                            if end == -1:
                                break
                            latest_in_chunk = buf[start : end + 2]
                            buf = buf[end + 2 :]
                        # 複数フレームまとめて届いた場合は最新のみ描画する
                        if latest_in_chunk is not None:
                            self._enqueue_latest_frame(latest_in_chunk)
            except Exception:
                if self._running:
                    time.sleep(0.5)

    def _render_latest_frame(self):
        with self._frame_lock:
            jpeg = self._latest_jpeg
            self._latest_jpeg = None
            self._render_scheduled = False
        if not self._running or not jpeg:
            return
        pix = QtGui.QPixmap()
        if pix.loadFromData(jpeg, "JPEG"):
            scaled = pix.scaled(
                self.video_label.size(),
                QtCore.Qt.AspectRatioMode.KeepAspectRatio,
                QtCore.Qt.TransformationMode.SmoothTransformation,
            )
            self.video_label.setPixmap(scaled)

    def mousePressEvent(self, event: QtGui.QMouseEvent):
        if event.button() == QtCore.Qt.MouseButton.LeftButton:
            self._drag_offset = event.globalPosition().toPoint() - self.frameGeometry().topLeft()
        super().mousePressEvent(event)

    def mouseMoveEvent(self, event: QtGui.QMouseEvent):
        if self._drag_offset is not None and event.buttons() & QtCore.Qt.MouseButton.LeftButton:
            self.move(event.globalPosition().toPoint() - self._drag_offset)
        super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event: QtGui.QMouseEvent):
        self._drag_offset = None
        super().mouseReleaseEvent(event)


class WebSlideSwitchTrayApp:
    """バックエンドサーバー管理とタスクバー常駐アイコンを統括"""

    def __init__(self, app: QtWidgets.QApplication):
        self.app = app
        self.app.setQuitOnLastWindowClosed(False)
        self.server_proc = None
        self.last_start_attempt = 0.0
        self.last_error = ""
        self._last_tray_state = None
        self._last_opened_image_id = None
        self._last_browser_open_at = 0.0

        self.poller = ServerPoller()
        self.popup = TrayPopupWindow(self.poller)
        self.camera_pip = CameraPipWindow()
        self.camera_pip.closed_by_user.connect(self._on_pip_closed_by_user)

        self.tray = QtWidgets.QSystemTrayIcon(create_tray_icon(False, False), self.app)
        self.tray.setToolTip("WebSlideSwitch: Starting")

        menu = QtWidgets.QMenu()
        act_show = menu.addAction("QR / Status")
        act_refresh = menu.addAction("Refresh Tunnel")
        act_web = menu.addAction("Open Browser")
        menu.addSeparator()
        act_quit = menu.addAction("Quit")

        act_show.triggered.connect(self.toggle_popup)
        act_refresh.triggered.connect(self.poller.refresh_tunnel)
        act_web.triggered.connect(lambda: webbrowser.open(f"http://localhost:{PORT}"))
        act_quit.triggered.connect(self.quit_app)

        self.tray.setContextMenu(menu)
        self.tray.activated.connect(self._on_tray_activated)
        self.tray.show()

        self.poller.info_updated.connect(self._on_info_updated)
        self.app.aboutToQuit.connect(self._stop_server)

        self._ensure_server_running()

        self.timer = QtCore.QTimer(self.app)
        self.timer.timeout.connect(self.poller.fetch_info)
        self.timer.start(2000)
        self.poller.fetch_info()

    def _is_server_alive(self) -> bool:
        try:
            with urllib.request.urlopen(f"{API_BASE}/api/info", timeout=1.0) as resp:
                return resp.status == 200
        except Exception:
            return False

    def _resolve_node_binary(self) -> str:
        # 1. インストーラ同梱の Node.js バイナリを最優先で使用
        node_name = "node.exe" if IS_WIN else "node"
        bundled_candidates = [
            BASE_DIR / "runtime" / node_name,
            BASE_DIR / node_name,
        ]
        for cand in bundled_candidates:
            if cand.exists() and (IS_WIN or os.access(cand, os.X_OK)):
                return str(cand)

        # 2. PATH 上の node を探索
        found = shutil.which("node")
        if found:
            return found

        # 3. OS 別の標準インストール先を探索
        if IS_WIN:
            candidates = [
                Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe",
                Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "nodejs" / "node.exe",
                Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "node" / "node.exe",
            ]
        elif IS_MAC:
            candidates = [
                Path("/opt/homebrew/bin/node"),
                Path("/usr/local/bin/node"),
                Path("/opt/local/bin/node"),
            ]
        else:
            candidates = [
                Path.home() / ".local" / "bin" / "node",
                Path("/usr/local/bin/node"),
                Path("/usr/bin/node"),
            ]
        for cand in candidates:
            if cand.exists() and (IS_WIN or os.access(cand, os.X_OK)):
                return str(cand)
        return ""

    def _ensure_server_running(self):
        if self._is_server_alive():
            self.last_error = ""
            return
        if self.server_proc and self.server_proc.poll() is None:
            return
        now = time.monotonic()
        if now - self.last_start_attempt < 3.0:
            return
        self.last_start_attempt = now

        node_bin = self._resolve_node_binary()
        if not node_bin:
            self.last_error = "node not found"
            return

        try:
            popen_kwargs = {}
            if IS_WIN:
                popen_kwargs["creationflags"] = (
                    subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
                )
            else:
                popen_kwargs["start_new_session"] = True
            with open(LOG_PATH, "ab") as log_fp:
                self.server_proc = subprocess.Popen(
                    [node_bin, str(BASE_DIR / "server.js")],
                    cwd=str(BASE_DIR),
                    stdout=log_fp,
                    stderr=subprocess.STDOUT,
                    **popen_kwargs,
                )
            self.last_error = ""
        except Exception as err:
            self.last_error = str(err)

    def _stop_server(self):
        if self.server_proc and self.server_proc.poll() is None:
            try:
                if IS_WIN:
                    subprocess.run(
                        ["taskkill", "/PID", str(self.server_proc.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        creationflags=subprocess.CREATE_NO_WINDOW,
                        check=False,
                    )
                else:
                    os.killpg(self.server_proc.pid, signal.SIGTERM)
            except Exception:
                try:
                    self.server_proc.terminate()
                except Exception:
                    pass

    def _on_tray_activated(self, reason):
        if reason in (
            QtWidgets.QSystemTrayIcon.ActivationReason.Trigger,
            QtWidgets.QSystemTrayIcon.ActivationReason.DoubleClick,
        ):
            self.toggle_popup()

    def toggle_popup(self):
        if self.popup.isVisible():
            self.popup.hide()
        else:
            self.poller.fetch_info()
            self.popup.show_near_cursor_or_corner()

    def _on_info_updated(self, info: dict):
        online = bool(info.get("_online"))
        mobile_count = int(info.get("mobileCount") or 0)
        tray_state = (mobile_count > 0, online)
        if tray_state != self._last_tray_state:
            self._last_tray_state = tray_state
            self.tray.setIcon(create_tray_icon(mobile_count > 0, online))
            if not online:
                self.tray.setToolTip("WebSlideSwitch: Starting...")
            elif mobile_count > 0:
                self.tray.setToolTip(f"WebSlideSwitch: Connected ({mobile_count})")
            else:
                self.tray.setToolTip("WebSlideSwitch: Waiting")
        if not online:
            self._ensure_server_running()
            if self.last_error:
                info = dict(info)
                info["_error"] = self.last_error
        camera_active = bool(info.get("cameraActive")) if online else False
        if camera_active:
            self.camera_pip.start_stream()
        elif self.camera_pip.isVisible():
            self.camera_pip.stop_stream()
        if online:
            latest_image_id = int(info.get("latestImageId") or 0)
            if self._last_opened_image_id is None:
                # 起動直後は既存画像でブラウザを勝手に開かないよう現在値だけ記録
                self._last_opened_image_id = latest_image_id
            elif latest_image_id > self._last_opened_image_id:
                self._last_opened_image_id = latest_image_id
                now = time.monotonic()
                # 複数枚連続送信時はタブ乱立を防ぐため5秒以内の重複オープンを抑制
                if now - self._last_browser_open_at >= 5.0:
                    self._last_browser_open_at = now
                    webbrowser.open(f"http://127.0.0.1:{PORT}/received")
        self.popup.update_info(info)

    def _on_pip_closed_by_user(self):
        def _notify():
            try:
                req = urllib.request.Request(f"{API_BASE}/api/camera-stop", method="POST", data=b"{}")
                urllib.request.urlopen(req, timeout=2.0).close()
            except Exception:
                pass
        threading.Thread(target=_notify, daemon=True).start()

    def quit_app(self):
        self.timer.stop()
        self.camera_pip.stop_stream()
        self._stop_server()
        self.tray.hide()
        self.app.quit()


def main():
    # KDE Wayland ネイティブでは Qt.Tool がタスクバーに表示され、右下座標配置も無視されやすいため
    # XWayland (DISPLAY) が利用可能な場合は xcb を優先してシステムトレイのみに統一する
    if sys.platform.startswith("linux") and os.environ.get("DISPLAY") and "QT_QPA_PLATFORM" not in os.environ:
        os.environ["QT_QPA_PLATFORM"] = "xcb"

    app = QtWidgets.QApplication(sys.argv)
    app.setApplicationName("WebSlideSwitch")
    app.setDesktopFileName("WebSlideSwitch")
    app.setWindowIcon(create_tray_icon(False, True))

    lock_file = QtCore.QLockFile(str(TEMP_DIR / "webslideswitch_tray.lock"))
    lock_file.setStaleLockTime(0)
    if not lock_file.tryLock(100):
        sys.exit(0)

    tray_app = WebSlideSwitchTrayApp(app)

    def handle_sig(_sig, _frame):
        tray_app.quit_app()

    signal.signal(signal.SIGINT, handle_sig)
    signal.signal(signal.SIGTERM, handle_sig)
    sys.exit(app.exec())


if __name__ == "__main__":
    main()

