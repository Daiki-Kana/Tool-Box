#!/usr/bin/env python3
# ==============================================================================
# WebSlideSwitch - Linux (Wayland / X11) ネイティブ仮想入力エンジン
# /dev/uinput による仮想マウス・仮想キーボード直結 ＋ wl-copy 日本語貼り付け
# ==============================================================================

import base64
import fcntl
import os
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time

# Linux uinput ioctl 定数 (x86_64)
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502
UI_DEV_SETUP = 0x405c5503
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566

# イベントタイプ・コード
EV_SYN = 0x00
EV_KEY = 0x01
EV_REL = 0x02
SYN_REPORT = 0

REL_X = 0x00
REL_Y = 0x01
REL_WHEEL = 0x08

BTN_LEFT = 0x110
BTN_RIGHT = 0x111

# Linux input-event-codes キー定義
KEY_ESC = 1
KEY_BACKSPACE = 14
KEY_TAB = 15
KEY_W = 17
KEY_ENTER = 28
KEY_LEFTCTRL = 29
KEY_L = 38
KEY_C = 46
KEY_V = 47
KEY_B = 48
KEY_SPACE = 57
KEY_F5 = 63
KEY_HOME = 102
KEY_UP = 103
KEY_LEFT = 105
KEY_RIGHT = 106
KEY_END = 107
KEY_DOWN = 108
KEY_MUTE = 113
KEY_VOLUMEDOWN = 114
KEY_VOLUMEUP = 115

COMMAND_KEY_MAP = {
    "NEXT": KEY_RIGHT,
    "PREV": KEY_LEFT,
    "FIRST": KEY_HOME,
    "LAST": KEY_END,
    "BLACK": KEY_B,
    "WHITE": KEY_W,
    "POINTER": KEY_L,
    "VOL_UP": KEY_VOLUMEUP,
    "VOL_DOWN": KEY_VOLUMEDOWN,
    "VOL_MUTE": KEY_MUTE,
    "PLAY_PAUSE": KEY_SPACE,
    "START_SLIDESHOW": KEY_F5,
    "EXIT_SLIDESHOW": KEY_ESC,
}

SPECIAL_KEY_MAP = {
    "ENTER": KEY_ENTER,
    "BACKSPACE": KEY_BACKSPACE,
    "TAB": KEY_TAB,
    "ESCAPE": KEY_ESC,
    "SPACE": KEY_SPACE,
    "UP": KEY_UP,
    "DOWN": KEY_DOWN,
    "LEFT": KEY_LEFT,
    "RIGHT": KEY_RIGHT,
}


class LinuxUInputDevice:
    """Linux /dev/uinput を使った仮想マウス・キーボード制御クラス"""

    def __init__(self):
        self.fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        self.scroll_accum = 0
        self.wl_copy_path = shutil.which("wl-copy")

        # サポートするイベントタイプを登録
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_SYN)
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_REL)

        # 相対移動・ホイールを登録
        for rel in (REL_X, REL_Y, REL_WHEEL):
            fcntl.ioctl(self.fd, UI_SET_RELBIT, rel)

        # マウスボタン・キーコードを登録
        all_keys = {
            BTN_LEFT,
            BTN_RIGHT,
            KEY_LEFTCTRL,
            KEY_C,
            KEY_V,
            *COMMAND_KEY_MAP.values(),
            *SPECIAL_KEY_MAP.values(),
        }
        for key in all_keys:
            fcntl.ioctl(self.fd, UI_SET_KEYBIT, key)

        # 仮想デバイス情報設定 (BUS_USB=0x03)
        setup = struct.pack(
            "HHHH80sI",
            0x03,
            0x1234,
            0x5678,
            1,
            b"WebSlideSwitch Virtual Input",
            0,
        )
        fcntl.ioctl(self.fd, UI_DEV_SETUP, setup)
        fcntl.ioctl(self.fd, UI_DEV_CREATE)
        # コンポジタ(libinput)側がデバイスを認識するまで僅かに待機
        time.sleep(0.15)

    def emit(self, ev_type, code, value):
        now = time.time()
        sec = int(now)
        usec = int((now - sec) * 1_000_000)
        pkt = struct.pack("qqHHi", sec, usec, ev_type, code, int(value))
        os.write(self.fd, pkt)

    def syn(self):
        self.emit(EV_SYN, SYN_REPORT, 0)

    def press_key(self, code):
        self.emit(EV_KEY, code, 1)
        self.syn()
        time.sleep(0.008)
        self.emit(EV_KEY, code, 0)
        self.syn()

    def combo_ctrl(self, code):
        self.emit(EV_KEY, KEY_LEFTCTRL, 1)
        self.syn()
        time.sleep(0.008)
        self.emit(EV_KEY, code, 1)
        self.syn()
        time.sleep(0.012)
        self.emit(EV_KEY, code, 0)
        self.syn()
        time.sleep(0.02)
        self.emit(EV_KEY, KEY_LEFTCTRL, 0)
        self.syn()

    def move_mouse(self, dx, dy):
        if dx != 0:
            self.emit(EV_REL, REL_X, dx)
        if dy != 0:
            self.emit(EV_REL, REL_Y, dy)
        if dx != 0 or dy != 0:
            self.syn()

    def click_mouse(self, button_code):
        self.emit(EV_KEY, button_code, 1)
        self.syn()
        time.sleep(0.015)
        self.emit(EV_KEY, button_code, 0)
        self.syn()

    def set_mouse_button(self, button_code, pressed):
        self.emit(EV_KEY, button_code, 1 if pressed else 0)
        self.syn()

    def scroll_mouse(self, delta):
        # ブラウザ/Windows準拠の細かなdeltaをLinuxのノッチ単位に平滑化
        self.scroll_accum += delta
        step_threshold = 30
        notches = 0
        while self.scroll_accum >= step_threshold:
            notches += 1
            self.scroll_accum -= step_threshold
        while self.scroll_accum <= -step_threshold:
            notches -= 1
            self.scroll_accum += step_threshold
        if notches != 0:
            self.emit(EV_REL, REL_WHEEL, notches)
            self.syn()

    def inject_text(self, text):
        if not text or not self.wl_copy_path:
            return False
        proc = subprocess.Popen(
            [self.wl_copy_path, "--type", "text/plain;charset=utf-8"],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        proc.communicate(input=text.encode("utf-8"), timeout=2)
        time.sleep(0.05)
        self.combo_ctrl(KEY_V)
        return True

    def close(self):
        if getattr(self, "fd", None) is not None:
            try:
                fcntl.ioctl(self.fd, UI_DEV_DESTROY)
            except OSError:
                pass
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None


class SmoothMouseSmoother:
    """受信したマウス移動量を約250Hz（4ms間隔）のマイクロステップへ分割補間するワーカー"""

    def __init__(self, dev: LinuxUInputDevice):
        self.dev = dev
        self._cond = threading.Condition()
        self._pending_x = 0.0
        self._pending_y = 0.0
        self._running = True
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def enqueue(self, dx: int, dy: int):
        if dx == 0 and dy == 0:
            return
        with self._cond:
            self._pending_x += dx
            self._pending_y += dy
            self._cond.notify()

    def flush(self):
        with self._cond:
            ix = int(round(self._pending_x))
            iy = int(round(self._pending_y))
            self._pending_x = 0.0
            self._pending_y = 0.0
        if ix != 0 or iy != 0:
            self.dev.move_mouse(ix, iy)

    def stop(self):
        with self._cond:
            self._running = False
            self._cond.notify_all()

    def _run(self):
        while True:
            with self._cond:
                while self._running and abs(self._pending_x) < 0.5 and abs(self._pending_y) < 0.5:
                    self._cond.wait()
                if not self._running:
                    break

                # 残量の45%ずつ滑らかに消費（微小残量は1px単位で取り切る）
                sx = self._take_step(self._pending_x)
                sy = self._take_step(self._pending_y)
                self._pending_x -= sx
                self._pending_y -= sy

            if sx != 0 or sy != 0:
                self.dev.move_mouse(sx, sy)
            time.sleep(0.004)

    @staticmethod
    def _take_step(rem: float) -> int:
        if abs(rem) < 0.5:
            return 0
        if abs(rem) <= 2.0:
            return 1 if rem > 0 else -1
        step = int(round(rem * 0.45))
        if step == 0:
            step = 1 if rem > 0 else -1
        return step


def main():
    try:
        dev = LinuxUInputDevice()
    except Exception as e:
        print(f"NATIVE_KEY_ENGINE_ERROR: {e}", file=sys.stderr, flush=True)
        sys.exit(1)

    smoother = SmoothMouseSmoother(dev)

    def handle_signal(_signum, _frame):
        smoother.stop()
        dev.close()
        sys.exit(0)

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    print("NATIVE_KEY_ENGINE_READY", flush=True)

    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            if line == "QUIT":
                break

            if line in COMMAND_KEY_MAP:
                dev.press_key(COMMAND_KEY_MAP[line])
                print("OK", flush=True)
            elif line.startswith("MOUSE_MOVE "):
                parts = line.split()
                if len(parts) >= 3:
                    smoother.enqueue(int(parts[1]), int(parts[2]))
            elif line == "MOUSE_CLICK_LEFT":
                smoother.flush()
                dev.click_mouse(BTN_LEFT)
                print("OK", flush=True)
            elif line == "MOUSE_CLICK_RIGHT":
                smoother.flush()
                dev.click_mouse(BTN_RIGHT)
                print("OK", flush=True)
            elif line == "MOUSE_DRAG_START":
                smoother.flush()
                dev.set_mouse_button(BTN_LEFT, True)
                print("OK", flush=True)
            elif line == "MOUSE_DRAG_END":
                smoother.flush()
                dev.set_mouse_button(BTN_LEFT, False)
                print("OK", flush=True)
            elif line.startswith("MOUSE_SCROLL "):
                parts = line.split()
                if len(parts) >= 2:
                    dev.scroll_mouse(int(parts[1]))
            elif line == "CMD_COPY":
                dev.combo_ctrl(KEY_C)
                print("OK", flush=True)
            elif line == "CMD_PASTE":
                dev.combo_ctrl(KEY_V)
                print("OK", flush=True)
            elif line.startswith("KEY_TEXT "):
                b64 = line[9:].strip()
                if b64:
                    try:
                        text = base64.b64decode(b64).decode("utf-8")
                        ok = dev.inject_text(text)
                        print(f"OK_TEXT: {len(text)} chars (wl_copy={ok})", flush=True)
                    except Exception as err:
                        print(f"ERR_TEXT: {err}", flush=True)
            elif line.startswith("KEY_SPECIAL "):
                key_name = line[12:].strip().upper()
                if key_name in SPECIAL_KEY_MAP:
                    dev.press_key(SPECIAL_KEY_MAP[key_name])
                    print("OK", flush=True)
    finally:
        smoother.stop()
        dev.close()


if __name__ == "__main__":
    main()

