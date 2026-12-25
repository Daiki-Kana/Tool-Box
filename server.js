// ==============================================================================
// WebSlideSwitch - プレゼンコントローラー サーバー (Native API & Cloudflare Tunnel版 v1.1)
// Win32低レベルAPI・Unicodeクリップボード注入 & 物理キーストローク送信
// ==============================================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const express = require('express');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;

// PINコード認証は無効化（即時接続・操作許可）

// ------------------------------------------------------------------------------
// 1. OS別 ネイティブ キーストローク / マウス送信管理 (Windows & Linux対応)
// ------------------------------------------------------------------------------
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
const { execFileSync } = require('child_process');

let engineProcess = null;
let engineMode = null; // 'windows' | 'mac_osascript' | 'linux_uinput' | 'linux_cli' | null
let isKeyEngineReady = false;
let linuxInputTool = null; // 'ydotool' | 'wtype' | 'xdotool' | null

// macOS環境で osascript が利用可能か確認
function canUseMacOsascript() {
  if (!IS_MAC) return false;
  try {
    execFileSync('which', ['osascript'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

// Linux環境で /dev/uinput に書き込み可能か確認
function canUseLinuxUInput() {
  if (!IS_LINUX) return false;
  try {
    fs.accessSync('/dev/uinput', fs.constants.W_OK);
    execFileSync('which', ['python3'], { stdio: 'ignore' });
    return fs.existsSync(path.join(__dirname, 'native_keys_linux.py'));
  } catch (e) {
    return false;
  }
}

// Linux環境で利用可能な外部入力コマンドを検出（/dev/uinput不可時のフォールバック）
function detectLinuxInputTool() {
  if (!IS_LINUX) return null;
  const sessionType = (process.env.XDG_SESSION_TYPE || '').toLowerCase();
  const candidates = sessionType === 'wayland'
    ? ['ydotool', 'wtype', 'xdotool']
    : ['xdotool', 'ydotool', 'wtype'];

  for (const cmd of candidates) {
    try {
      execFileSync('which', [cmd], { stdio: 'ignore' });
      return cmd;
    } catch (e) {}
  }
  return null;
}

// Windows (powershell) / Linux (python3 uinput) の常駐パイプエンジンを共通起動
function startPipeEngine(command, args, modeLabel) {
  try {
    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    engineProcess = proc;

    proc.stdout.on('data', (data) => {
      const output = data.toString().trim();
      if (output.includes('NATIVE_KEY_ENGINE_READY')) {
        isKeyEngineReady = true;
        console.log(`[NativeKey] ${modeLabel} が準備完了しました`);
      } else if (output.startsWith('OK_TEXT')) {
        console.log(`[NativeKey] 貼り付け注入完了: ${output}`);
      }
    });

    proc.stderr.on('data', (data) => {
      console.error(`[NativeKey Error]: ${data.toString()}`);
    });

    proc.on('error', (err) => {
      console.error('[NativeKey] 起動エラー:', err.message);
      isKeyEngineReady = false;
      if (engineProcess === proc) engineProcess = null;
    });

    proc.on('exit', (code) => {
      console.warn(`[NativeKey] プロセス終了 (code: ${code})。再起動します...`);
      isKeyEngineReady = false;
      if (engineProcess === proc) engineProcess = null;
      setTimeout(initNativeKeyEngine, 2000);
    });
  } catch (err) {
    console.error('[NativeKey] 起動失敗:', err);
  }
}

function initNativeKeyEngine() {
  if (IS_WIN) {
    const scriptPath = path.join(__dirname, 'native_keys.ps1');
    if (!fs.existsSync(scriptPath)) {
      console.warn('[NativeKey] native_keys.ps1 が見つからないためスキップします');
      return;
    }
    engineMode = 'windows';
    startPipeEngine('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], 'Windows Native入力エンジン & スリープ抑止');
    return;
  }

  if (IS_MAC) {
    if (canUseMacOsascript()) {
      engineMode = 'mac_osascript';
      isKeyEngineReady = true;
      console.log('[NativeKey] macOS入力エンジン (osascript) が利用可能です');
    } else {
      engineMode = null;
      isKeyEngineReady = false;
      console.log('[NativeKey] macOS osascript 未検出のため、サーバー中継・Web機能のみで動作します');
    }
    return;
  }

  if (IS_LINUX && canUseLinuxUInput()) {
    const pyScriptPath = path.join(__dirname, 'native_keys_linux.py');
    engineMode = 'linux_uinput';
    startPipeEngine('python3', ['-u', pyScriptPath], 'Linux uinput 仮想マウス・キーボードエンジン');
    return;
  }

  linuxInputTool = detectLinuxInputTool();
  if (linuxInputTool) {
    engineMode = 'linux_cli';
    isKeyEngineReady = true;
    console.log(`[NativeKey] Linux入力エンジン (${linuxInputTool}) が利用可能です`);
  } else {
    engineMode = null;
    isKeyEngineReady = false;
    console.log('[NativeKey] Linuxネイティブ入力ツール未検出のため、サーバー中継・Web機能のみで動作します');
  }
}

// プロセス終了時に常駐入力エンジン子プロセスを確実に終了
process.on('exit', () => {
  if (engineProcess) {
    try { engineProcess.stdin.write('QUIT\n'); engineProcess.kill(); } catch (e) {}
  }
});

// Linux外部コマンド用フォールバックディスパッチ（uinput不可環境向け）
function runLinuxCliAction(data) {
  if (!linuxInputTool || !data) return false;
  try {
    const keyMap = {
      next: 'Right',
      prev: 'Left',
      first: 'Home',
      last: 'End',
      black: 'b',
      white: 'w',
      pointer: 'l',
      play_pause: 'space',
      start_slideshow: 'F5',
      exit_slideshow: 'Escape'
    };
    if (linuxInputTool === 'xdotool') {
      if (data.type === 'command' && keyMap[data.action]) {
        spawn('xdotool', ['key', keyMap[data.action]], { stdio: 'ignore', detached: true }).unref();
        return true;
      } else if (data.type === 'mouse_move') {
        spawn('xdotool', ['mousemove_relative', '--', String(Math.round(data.dx)), String(Math.round(data.dy))], { stdio: 'ignore', detached: true }).unref();
        return true;
      } else if (data.type === 'mouse_click') {
        spawn('xdotool', ['click', data.button === 'right' ? '3' : '1'], { stdio: 'ignore', detached: true }).unref();
        return true;
      }
    } else if (linuxInputTool === 'wtype') {
      if (data.type === 'command' && keyMap[data.action]) {
        spawn('wtype', ['-k', keyMap[data.action]], { stdio: 'ignore', detached: true }).unref();
        return true;
      } else if (data.type === 'keyboard_text' && data.text) {
        spawn('wtype', [String(data.text)], { stdio: 'ignore', detached: true }).unref();
        return true;
      }
    }
  } catch (err) {
    console.warn('[NativeKey Linux] 実行エラー:', err.message);
  }
  return false;
}

// macOS用 osascript フォールバックディスパッチ（アクセシビリティ権限が必要）
function runMacOsascriptAction(data) {
  if (!IS_MAC || !data) return false;
  const runScript = (script) => {
    spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true }).unref();
    return true;
  };
  try {
    const actionKeyCodeMap = {
      next: 124, // Right Arrow
      prev: 123, // Left Arrow
      first: 115, // Home
      last: 119, // End
      play_pause: 49, // Space
      start_slideshow: 96, // F5
      exit_slideshow: 53 // Escape
    };
    const actionCharMap = {
      black: 'b',
      white: 'w',
      pointer: 'l'
    };
    const specialKeyCodeMap = {
      ENTER: 36,
      BACKSPACE: 51,
      TAB: 48,
      ESC: 53,
      UP: 126,
      DOWN: 125,
      LEFT: 123,
      RIGHT: 124
    };
    if (data.type === 'command') {
      const action = data.action;
      if (Object.prototype.hasOwnProperty.call(actionKeyCodeMap, action)) {
        return runScript(`tell application "System Events" to key code ${actionKeyCodeMap[action]}`);
      }
      if (Object.prototype.hasOwnProperty.call(actionCharMap, action)) {
        return runScript(`tell application "System Events" to keystroke "${actionCharMap[action]}"`);
      }
      if (action === 'copy') {
        return runScript('tell application "System Events" to keystroke "c" using command down');
      }
      if (action === 'paste') {
        return runScript('tell application "System Events" to keystroke "v" using command down');
      }
    } else if (data.type === 'clipboard') {
      if (data.action === 'copy') {
        return runScript('tell application "System Events" to keystroke "c" using command down');
      }
      if (data.action === 'paste') {
        return runScript('tell application "System Events" to keystroke "v" using command down');
      }
    } else if (data.type === 'keyboard_key') {
      const key = String(data.key || '').toUpperCase();
      if (Object.prototype.hasOwnProperty.call(specialKeyCodeMap, key)) {
        return runScript(`tell application "System Events" to key code ${specialKeyCodeMap[key]}`);
      }
    } else if (data.type === 'keyboard_text' && data.text) {
      const escaped = String(data.text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return runScript(`tell application "System Events" to keystroke "${escaped}"`);
    }
  } catch (err) {
    console.warn('[NativeKey macOS] 実行エラー:', err.message);
  }
  return false;
}

function isPipeEngineActive() {
  return engineMode === 'windows' || engineMode === 'linux_uinput';
}

// キー送信実行関数
function sendNativeKey(action) {
  if (!isPipeEngineActive()) {
    if (engineMode === 'mac_osascript') {
      return runMacOsascriptAction({ type: 'command', action });
    }
    return runLinuxCliAction({ type: 'command', action });
  }
  const cmd = action.toUpperCase();

  if (!engineProcess || !engineProcess.stdin.writable) {
    console.warn('[NativeKey] プロセス再起動中...');
    initNativeKeyEngine();
    return false;
  }

  try {
    engineProcess.stdin.write(`${cmd}\n`);
    console.log(`[NativeKey] キー送信実行: ${cmd}`);
    return true;
  } catch (err) {
    console.error(`[NativeKey] 送信失敗:`, err);
    return false;
  }
}

// 低レイテンシ マウス・コマンド送信関数
function sendNativeMouse(cmd) {
  if (!isPipeEngineActive()) return false;
  if (!engineProcess || !engineProcess.stdin.writable) {
    initNativeKeyEngine();
    return false;
  }
  try {
    engineProcess.stdin.write(`${cmd}\n`);
    return true;
  } catch (err) {
    return false;
  }
}

// マウス移動・スクロールの合算（Coalescing）バッファ
// 高頻度パケットによるPowerShell標準入力パイプの詰まり・遅延・暴走を防止
let pendingMouseDx = 0;
let pendingMouseDy = 0;
let pendingScrollDelta = 0;
let mouseFlushTimer = null;

function flushNativeMouse() {
  mouseFlushTimer = null;
  const dx = pendingMouseDx;
  const dy = pendingMouseDy;
  const scroll = pendingScrollDelta;
  pendingMouseDx = 0;
  pendingMouseDy = 0;
  pendingScrollDelta = 0;

  if (dx !== 0 || dy !== 0) {
    sendNativeMouse(`MOUSE_MOVE ${dx} ${dy}`);
  }
  if (scroll !== 0) {
    sendNativeMouse(`MOUSE_SCROLL ${scroll}`);
  }
}

function queueNativeMouseMove(dx, dy) {
  if (engineMode === 'linux_uinput') {
    // Linux uinput側でマイクロステップ補間を行うため16ms溜め込みなしで即時転送
    sendNativeMouse(`MOUSE_MOVE ${dx} ${dy}`);
    return;
  }
  pendingMouseDx += dx;
  pendingMouseDy += dy;
  if (!mouseFlushTimer) {
    // 16ms（約60Hz）で合算フラッシュ
    mouseFlushTimer = setTimeout(flushNativeMouse, 16);
  }
}

function queueNativeMouseScroll(delta) {
  pendingScrollDelta += delta;
  if (!mouseFlushTimer) {
    mouseFlushTimer = setTimeout(flushNativeMouse, 16);
  }
}

// OSネイティブ操作（マウス・キーボード・コマンド）の統合ハンドラ
function handleNativeAction(data) {
  if (!data) return false;

  if (!isPipeEngineActive()) {
    if (engineMode === 'mac_osascript') {
      return runMacOsascriptAction(data);
    }
    return runLinuxCliAction(data);
  }

  if (data.type === 'mouse_move') {
    const dx = Math.round(data.dx);
    const dy = Math.round(data.dy);
    if (dx !== 0 || dy !== 0) {
      queueNativeMouseMove(dx, dy);
    }
    return true;
  }

  // クリック・ドラッグ・スクロール等のイベント時は、直前のマウス移動合算を確実に先行反映
  if (mouseFlushTimer) {
    flushNativeMouse();
  }

  if (data.type === 'mouse_click') {
    if (data.button === 'right') return sendNativeMouse('MOUSE_CLICK_RIGHT');
    return sendNativeMouse('MOUSE_CLICK_LEFT');
  }

  if (data.type === 'mouse_drag') {
    if (data.state === 'start') return sendNativeMouse('MOUSE_DRAG_START');
    return sendNativeMouse('MOUSE_DRAG_END');
  }

  if (data.type === 'mouse_scroll') {
    queueNativeMouseScroll(Math.round(data.delta));
    return true;
  }

  if (data.type === 'clipboard') {
    if (data.action === 'copy') return sendNativeMouse('CMD_COPY');
    if (data.action === 'paste') return sendNativeMouse('CMD_PASTE');
    return false;
  }

  if (data.type === 'keyboard_text') {
    const text = String(data.text || '');
    if (text) {
      const b64 = Buffer.from(text, 'utf-8').toString('base64');
      console.log(`[Keyboard] テキスト入力送信: "${text}"`);
      return sendNativeMouse(`KEY_TEXT ${b64}`);
    }
    return false;
  }

  if (data.type === 'keyboard_key') {
    const key = String(data.key || '').toUpperCase();
    if (key) {
      console.log(`[Keyboard] 特殊キー送信: ${key}`);
      return sendNativeMouse(`KEY_SPECIAL ${key}`);
    }
    return false;
  }

  if (data.type === 'command') {
    const action = data.action;
    if (action === 'copy') return sendNativeMouse('CMD_COPY');
    if (action === 'paste') return sendNativeMouse('CMD_PASTE');
    if (action === 'drag_start') return sendNativeMouse('MOUSE_DRAG_START');
    if (action === 'drag_end') return sendNativeMouse('MOUSE_DRAG_END');
    return sendNativeKey(action);
  }

  return false;
}

// 初期化実行
initNativeKeyEngine();

// ------------------------------------------------------------------------------
// 2. Cloudflare Tunnel 自動連携 & セルフヒーリング (Windows / Linux / macOS対応)
// ------------------------------------------------------------------------------
let cloudflaredProcess = null;
let untunTunnel = null;
let currentTunnelUrl = '';
let tunnelMode = ''; // 'tailscale' | 'cloudflare' | ''
let tunnelErrorMessage = '';
let isRestartingTunnel = false;
let isStartingTunnel = false;
let tunnelRetryCount = 0;
let tunnelRestartTimer = null;
let tunnelGeneration = 0;
let tunnelHealthTimer = null;
let tunnelHealthFailCount = 0;
let isCheckingTunnelHealth = false;
let lastTunnelRateLimited = false;

function broadcastTunnelUpdate() {
  const payload = JSON.stringify({
    type: 'tunnel_update',
    tunnelRemoteUrl: currentTunnelUrl ? `${currentTunnelUrl}/` : '',
    hasTunnel: !!currentTunnelUrl
  });

  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(payload);
    }
  }
}

async function probeTunnelOnce(baseUrl, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/info`, {
      signal: controller.signal,
      cache: 'no-store'
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, status: 0, code: e?.cause?.code || e?.code || '' };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForTunnelReachable(baseUrl, maxAttempts = 3, expectedGen = tunnelGeneration) {
  for (let i = 0; i < maxAttempts; i++) {
    if (expectedGen !== tunnelGeneration || isRestartingTunnel) return false;
    const probe = await probeTunnelOnce(baseUrl, 2000);
    if (probe.ok) return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

function stopTunnelHealthCheck() {
  if (tunnelHealthTimer) {
    clearInterval(tunnelHealthTimer);
    tunnelHealthTimer = null;
  }
  tunnelHealthFailCount = 0;
  isCheckingTunnelHealth = false;
}

// Tailscale Funnel の公開 HTTPS URL を検出（有効時は Cloudflare Quick Tunnel より最優先）
function resolveTailscaleFunnelUrl() {
  try {
    const out = execFileSync('tailscale', ['funnel', 'status', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000
    });
    const status = JSON.parse(out || '{}');
    const allowFunnel = status && status.AllowFunnel ? status.AllowFunnel : {};
    for (const [hostPort, enabled] of Object.entries(allowFunnel)) {
      if (!enabled) continue;
      // "fedra-lenovo.tail402633.ts.net:443" -> "https://fedra-lenovo.tail402633.ts.net"
      const m = String(hostPort).match(/^([^:]+)(?::(\d+))?$/);
      if (!m) continue;
      const host = m[1].replace(/\.$/, '');
      const port = m[2] || '443';
      return port === '443' ? `https://${host}` : `https://${host}:${port}`;
    }
  } catch (e) {}
  return '';
}

function startTunnelHealthCheck() {
  stopTunnelHealthCheck();
  tunnelHealthTimer = setInterval(async () => {
    if (!currentTunnelUrl || isRestartingTunnel || isStartingTunnel || isCheckingTunnelHealth) return;
    isCheckingTunnelHealth = true;
    const targetUrl = currentTunnelUrl;
    const expectedGen = tunnelGeneration;
    try {
      // Tailscale Funnel 利用時は Funnel 設定が維持されているか確認（無効化された場合のみ再解決）
      if (tunnelMode === 'tailscale') {
        const tsUrl = resolveTailscaleFunnelUrl();
        if (tsUrl && tsUrl !== currentTunnelUrl) {
          currentTunnelUrl = tsUrl;
          broadcastTunnelUpdate();
        } else if (!tsUrl) {
          console.warn('[Tailscale] Funnel が無効化されたためトンネルを再検出します...');
          restartCloudflareTunnel();
        }
        return;
      }

      // Cloudflare Quick Tunnel 利用時でも、後から Tailscale Funnel が有効化されたら自動昇格
      const tsUrl = resolveTailscaleFunnelUrl();
      if (tsUrl) {
        console.log(`[Tailscale] Funnel を検出しました。切替先: ${tsUrl}/`);
        restartCloudflareTunnel();
        return;
      }

      const probe = await probeTunnelOnce(targetUrl, 5000);
      if (expectedGen !== tunnelGeneration || currentTunnelUrl !== targetUrl) return;
      if (probe.ok) {
        tunnelHealthFailCount = 0;
      } else {
        // Cloudflare明確エラー(530/404等)は2回連続、DNS未反映等は4回連続で再起動（誤爆ループ防止）
        const isHardTunnelError = probe.status === 530 || probe.status === 404 || probe.status === 502;
        const threshold = isHardTunnelError ? 2 : 4;
        tunnelHealthFailCount++;
        console.warn(`[Cloudflare] トンネル死活確認失敗 (${tunnelHealthFailCount}/${threshold}, status=${probe.status}): ${targetUrl}/`);
        if (tunnelHealthFailCount >= threshold) {
          console.warn('[Cloudflare] トンネル切断または無効化を検知したため自動再起動します...');
          restartCloudflareTunnel();
        }
      }
    } finally {
      isCheckingTunnelHealth = false;
    }
  }, 30000);
}

async function onTunnelUrlReady(rawUrl, expectedGen = tunnelGeneration) {
  const cleanUrl = String(rawUrl || '').replace(/\/$/, '');
  if (!cleanUrl || cleanUrl === currentTunnelUrl) return;
  if (expectedGen !== tunnelGeneration || isRestartingTunnel) return;

  // 短時間だけ疎通確認し、PC側DNS反映待ちでも自殺再起動せず即座にQRを公開する
  console.log(`[Cloudflare] トンネルURL確認中: ${cleanUrl}/`);
  await waitForTunnelReachable(cleanUrl, 3, expectedGen);
  if (expectedGen !== tunnelGeneration || isRestartingTunnel) return;

  currentTunnelUrl = cleanUrl;
  tunnelErrorMessage = '';
  lastTunnelRateLimited = false;
  tunnelRetryCount = 0;
  tunnelHealthFailCount = 0;
  console.log('================================================================');
  console.log('  [Cloudflare] トンネルURLが正常に発行されました:');
  console.log(`  👉 ${currentTunnelUrl}/`);
  console.log('  【スマホのカメラで下記QRコードを読み取れば即座に操作可能】');
  console.log('================================================================');
  QRCode.toString(`${currentTunnelUrl}/`, { type: 'terminal', small: true }, (err, qr) => {
    if (!err && qr) console.log(qr);
  });
  broadcastTunnelUpdate();
  startTunnelHealthCheck();
}

// OSに応じた実行可能な cloudflared バイナリを解決
function resolveCloudflaredBinary() {
  const localName = IS_WIN ? 'cloudflared.exe' : 'cloudflared';
  const localPath = path.join(__dirname, localName);
  if (fs.existsSync(localPath)) {
    try {
      if (IS_WIN) return localPath;
      fs.accessSync(localPath, fs.constants.X_OK);
      return localPath;
    } catch (e) {}
  }

  try {
    const cmd = IS_WIN ? 'where' : 'which';
    const found = execFileSync(cmd, ['cloudflared'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split(/\r?\n/)[0];
    if (found) return found;
  } catch (e) {}

  // untun がキャッシュ済みの cloudflared バイナリを優先再利用（直接spawnで監視・エラー制御を確実化）
  try {
    const untunDir = path.join(os.tmpdir(), 'node-untun');
    if (fs.existsSync(untunDir)) {
      const bins = fs.readdirSync(untunDir)
        .filter((name) => name.startsWith('cloudflared'))
        .sort()
        .reverse();
      for (const name of bins) {
        const candidate = path.join(untunDir, name);
        try {
          if (IS_WIN || fs.accessSync(candidate, fs.constants.X_OK) === undefined) {
            return candidate;
          }
        } catch (e) {}
      }
    }
  } catch (e) {}

  return null;
}

function scheduleTunnelRetry(isRateLimited = false) {
  if (isRestartingTunnel) return;
  if (tunnelRestartTimer) clearTimeout(tunnelRestartTimer);
  // 429 Too Many Requests時は長め(60〜120秒)に待機してレートリミット解除を待つ
  const delayMs = isRateLimited
    ? Math.min(180000, 60000 * Math.max(1, Math.min(tunnelRetryCount + 1, 3)))
    : Math.min(30000, 5000 * Math.pow(1.5, Math.min(tunnelRetryCount, 4)));
  tunnelRetryCount++;
  console.log(`[Cloudflare] ${Math.round(delayMs / 1000)}秒後に再接続を試みます...`);
  tunnelRestartTimer = setTimeout(startCloudflareTunnel, delayMs);
}

async function stopActiveTunnel() {
  tunnelGeneration++;
  stopTunnelHealthCheck();
  if (tunnelRestartTimer) {
    clearTimeout(tunnelRestartTimer);
    tunnelRestartTimer = null;
  }
  if (cloudflaredProcess) {
    try { cloudflaredProcess.kill(); } catch (e) {}
    cloudflaredProcess = null;
  }
  if (untunTunnel) {
    const activeUntun = untunTunnel;
    untunTunnel = null;
    try {
      await Promise.race([
        activeUntun.close(),
        new Promise((r) => setTimeout(r, 3000))
      ]);
    } catch (e) {}
  }
}

async function startCloudflareTunnel() {
  if (isStartingTunnel || isRestartingTunnel) return;
  isStartingTunnel = true;
  const myGen = ++tunnelGeneration;

  // 0. Tailscale Funnel が有効なら最優先で使用（固定URL・429ゼロ・スマホアプリ不要）
  const tailscaleUrl = resolveTailscaleFunnelUrl();
  if (tailscaleUrl) {
    tunnelMode = 'tailscale';
    currentTunnelUrl = tailscaleUrl;
    tunnelErrorMessage = '';
    lastTunnelRateLimited = false;
    tunnelRetryCount = 0;
    tunnelHealthFailCount = 0;
    console.log('================================================================');
    console.log('  [Tailscale Funnel] 固定URLを検出しました:');
    console.log(`  👉 ${currentTunnelUrl}/`);
    console.log('  【スマホのカメラで下記QRコードを読み取れば即座に操作可能】');
    console.log('================================================================');
    QRCode.toString(`${currentTunnelUrl}/`, { type: 'terminal', small: true }, (err, qr) => {
      if (!err && qr) console.log(qr);
    });
    broadcastTunnelUpdate();
    startTunnelHealthCheck();
    isStartingTunnel = false;
    return;
  }

  tunnelMode = 'cloudflare';
  const binPath = resolveCloudflaredBinary();

  // 1. 直接実行可能な cloudflared バイナリがある場合（http2固定で接続安定化）
  if (binPath) {
    try {
      console.log(`[Cloudflare] クイックトンネルを起動しています (${path.basename(binPath)})...`);
      const proc = spawn(binPath, [
        'tunnel',
        '--protocol', 'http2',
        '--no-autoupdate',
        '--url', `http://localhost:${PORT}`
      ]);
      cloudflaredProcess = proc;

      const handleOutput = (data) => {
        if (myGen !== tunnelGeneration) return;
        const text = data.toString();
        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match) onTunnelUrlReady(match[0], myGen);
        if (text.includes('429 Too Many Requests') || text.includes('error code: 1015')) {
          lastTunnelRateLimited = true;
          tunnelErrorMessage = 'Rate limited (429). Retrying...';
          console.error('[Cloudflare] レートリミット (429 / 1015) を検知しました。待機後に再試行します。');
        }
        if (text.includes('Unauthorized: Tunnel not found')) {
          console.warn('[Cloudflare] トンネル無効化 (Tunnel not found) を検知したため再起動します...');
          restartCloudflareTunnel();
        }
      };

      proc.stdout.on('data', handleOutput);
      proc.stderr.on('data', handleOutput);

      proc.on('exit', (code) => {
        if (myGen !== tunnelGeneration) return;
        const rateLimited = lastTunnelRateLimited;
        lastTunnelRateLimited = false;
        console.warn(`[Cloudflare] トンネルが終了しました (code: ${code})。再接続を試みます...`);
        cloudflaredProcess = null;
        stopTunnelHealthCheck();
        currentTunnelUrl = '';
        broadcastTunnelUpdate();
        scheduleTunnelRetry(rateLimited);
      });

      proc.on('error', (err) => {
        console.error('[Cloudflare] プロセスエラー:', err.message);
      });
      isStartingTunnel = false;
      return;
    } catch (err) {
      console.error('[Cloudflare] バイナリ起動エラー:', err.message);
    }
  }

  // 2. バイナリ未配置時は untun を使って OS別の cloudflared を自動取得・起動
  try {
    console.log('[Cloudflare] untun 経由でクイックトンネルを起動しています...');
    const { startTunnel } = await import('untun');
    if (myGen !== tunnelGeneration || isRestartingTunnel) return;
    const tunnel = await startTunnel({
      url: `http://localhost:${PORT}`,
      acceptCloudflareNotice: true,
      extraArgs: ['--protocol', 'http2', '--no-autoupdate']
    });
    if (myGen !== tunnelGeneration || isRestartingTunnel) {
      if (tunnel && typeof tunnel.close === 'function') {
        try { await Promise.race([tunnel.close(), new Promise((r) => setTimeout(r, 2000))]); } catch (e) {}
      }
      return;
    }
    if (!tunnel) {
      throw new Error('untun startTunnel が null を返しました');
    }
    untunTunnel = tunnel;
    const url = await tunnel.getURL();
    if (myGen !== tunnelGeneration || isRestartingTunnel) return;
    if (url) {
      isStartingTunnel = false;
      onTunnelUrlReady(url, myGen);
      return;
    }
    throw new Error('トンネルURLを取得できませんでした');
  } catch (err) {
    if (myGen !== tunnelGeneration) return;
    console.error('[Cloudflare] untun 起動エラー:', err.message);
    stopTunnelHealthCheck();
    currentTunnelUrl = '';
    broadcastTunnelUpdate();
    scheduleTunnelRetry();
  } finally {
    if (myGen === tunnelGeneration) {
      isStartingTunnel = false;
    }
  }
}

// トンネル再起動関数
async function restartCloudflareTunnel() {
  if (isRestartingTunnel) return currentTunnelUrl;
  isRestartingTunnel = true;
  currentTunnelUrl = '';
  broadcastTunnelUpdate();
  await stopActiveTunnel();

  await new Promise((r) => setTimeout(r, 800));
  isRestartingTunnel = false;
  isStartingTunnel = false;
  startCloudflareTunnel();

  let attempts = 0;
  while (!currentTunnelUrl && attempts < 40) {
    await new Promise((r) => setTimeout(r, 500));
    attempts++;
  }
  return currentTunnelUrl;
}

startCloudflareTunnel();

// ------------------------------------------------------------------------------
// 3. ネットワーク情報
// ------------------------------------------------------------------------------
const VIRTUAL_NIC_PATTERN = /^(docker|veth|br-|virbr|vmnet|vboxnet|tailscale|wg|tun|tap|zt|utun)/i;
const WIFI_NIC_PATTERN = /wi-?fi|wlan|wlp|wireless/i;

function isPrivateLanIpv4(ip) {
  return /^192\.168\./.test(ip) || /^10\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const name of Object.keys(interfaces)) {
    if (VIRTUAL_NIC_PATTERN.test(name)) continue;
    for (const net of interfaces[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        const isWifi = WIFI_NIC_PATTERN.test(name);
        const isReachableLan = isPrivateLanIpv4(net.address) && net.netmask !== '255.255.255.255';
        addresses.push({
          name,
          address: net.address,
          netmask: net.netmask,
          isWifi,
          isReachableLan
        });
      }
    }
  }

  // 到達可能なプライベートLAN IP → Wi-Fi の順で優先
  addresses.sort((a, b) => {
    if (a.isReachableLan !== b.isReachableLan) return b.isReachableLan ? 1 : -1;
    return (b.isWifi ? 1 : 0) - (a.isWifi ? 1 : 0);
  });
  return addresses;
}

function getDetailedNetworkInterfaces() {
  const interfaces = os.networkInterfaces();
  const list = [];

  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name]) {
      list.push({
        name,
        family: net.family,
        address: net.address,
        netmask: net.netmask,
        mac: net.mac,
        internal: net.internal,
        isWifi: WIFI_NIC_PATTERN.test(name)
      });
    }
  }

  return list;
}

// ドライブ・ストレージ容量の取得 (fs.statfs)
async function getDiskStorageInfo() {
  return new Promise((resolve) => {
    const targetDir = process.cwd();
    fs.statfs(targetDir, (err, stats) => {
      if (err || !stats) {
        return resolve(null);
      }
      try {
        const total = (Number(stats.bsize) * Number(stats.blocks)) / (1024 ** 3);
        const free = (Number(stats.bsize) * Number(stats.bfree)) / (1024 ** 3);
        const used = total - free;
        const pct = total > 0 ? Math.round((used / total) * 100) : 0;
        resolve({
          totalGb: total.toFixed(1),
          freeGb: free.toFixed(1),
          usedGb: used.toFixed(1),
          usagePercent: pct
        });
      } catch (e) {
        resolve(null);
      }
    });
  });
}

// パブリックIP（グローバルIP）の非同期取得（キャッシュ付き）
let cachedPublicIp = null;
let lastPublicIpFetch = 0;
async function getPublicIp() {
  const now = Date.now();
  if (cachedPublicIp && (now - lastPublicIpFetch < 60000)) {
    return cachedPublicIp;
  }
  try {
    const res = await fetch('https://api.ipify.org?format=json', {
      signal: AbortSignal.timeout(1500)
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.ip) {
        cachedPublicIp = data.ip;
        lastPublicIpFetch = now;
        return cachedPublicIp;
      }
    }
  } catch (e) {
    // 外部通信オフライン時はスキップ
  }
  return cachedPublicIp || '--';
}

function getPrimaryIp() {
  const ips = getLocalIpAddresses();
  return ips.length > 0 ? ips[0].address : 'localhost';
}

// ------------------------------------------------------------------------------
// CORS許可（Cloudflare Pages/Vercel等の外部ホストからのAPI・情報取得を許可）
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
  res.header('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(express.json());

// ------------------------------------------------------------------------------
// スマホからの画像受信・ローカル限定ギャラリー (/received)
// ------------------------------------------------------------------------------
const RECEIVED_IMAGES_DIR = path.join(os.homedir(), 'Pictures', 'ToolBox');
const ALLOWED_IMAGE_TYPES = {
  'image/png': { ext: 'png', mime: 'image/png' },
  'image/jpeg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/jpg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/webp': { ext: 'webp', mime: 'image/webp' },
  'image/gif': { ext: 'gif', mime: 'image/gif' }
};
const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};
let latestReceivedImageId = 0;
let receivedImages = [];

function ensureReceivedDir() {
  try {
    fs.mkdirSync(RECEIVED_IMAGES_DIR, { recursive: true });
  } catch (e) {}
}

function loadExistingReceivedImages() {
  ensureReceivedDir();
  try {
    const entries = fs.readdirSync(RECEIVED_IMAGES_DIR)
      .filter((name) => Object.prototype.hasOwnProperty.call(EXT_TO_MIME, path.extname(name).toLowerCase()))
      .map((name) => {
        const full = path.join(RECEIVED_IMAGES_DIR, name);
        const st = fs.statSync(full);
        return {
          filename: name,
          mime: EXT_TO_MIME[path.extname(name).toLowerCase()],
          size: st.size,
          createdAt: st.mtimeMs
        };
      })
      .filter((item) => item.size > 0)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 200);
    receivedImages = entries.map((item, idx) => ({ id: entries.length - idx, ...item }));
    latestReceivedImageId = receivedImages.length > 0 ? receivedImages[0].id : 0;
  } catch (e) {
    receivedImages = [];
  }
}

loadExistingReceivedImages();

// トンネル（Cloudflare / Tailscale）経由は127.0.0.1からプロキシされるため転送ヘッダも確認して遮断
function isLocalRequest(req) {
  const proxyHeaders = [
    'x-forwarded-for',
    'x-real-ip',
    'cf-connecting-ip',
    'forwarded',
    'x-forwarded-host',
    'tailscale-user-login'
  ];
  if (proxyHeaders.some((h) => Boolean(req.headers[h]))) {
    return false;
  }
  const addr = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function verifyImageMagic(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (ext === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (ext === 'jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === 'gif') {
    const hdr = buf.subarray(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  if (ext === 'webp') {
    return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function broadcastToReceivedClients(payloadObj) {
  const raw = JSON.stringify(payloadObj);
  for (const [sock, inf] of clients.entries()) {
    if (sock.readyState === sock.OPEN && inf.type === 'received') {
      try { sock.send(raw); } catch (e) {}
    }
  }
}

function formatImageTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function requireLocalOnly(req, res, next) {
  if (!isLocalRequest(req)) {
    return res.status(403).send('Forbidden');
  }
  next();
}

app.get(['/received', '/received.html'], requireLocalOnly, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'received.html'));
});

app.post(
  '/api/upload-image',
  express.raw({ type: Object.keys(ALLOWED_IMAGE_TYPES), limit: '25mb' }),
  (req, res) => {
    const rawType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const typeInfo = ALLOWED_IMAGE_TYPES[rawType];
    if (!typeInfo) {
      return res.status(415).json({ ok: false, error: 'unsupported_type' });
    }
    const buf = req.body;
    if (!verifyImageMagic(buf, typeInfo.ext)) {
      return res.status(400).json({ ok: false, error: 'invalid_image' });
    }
    try {
      ensureReceivedDir();
      const rand = crypto.randomBytes(2).toString('hex');
      const filename = `${formatImageTimestamp(new Date())}_${rand}.${typeInfo.ext}`;
      const fullPath = path.join(RECEIVED_IMAGES_DIR, filename);
      fs.writeFileSync(fullPath, buf);

      latestReceivedImageId += 1;
      const entry = {
        id: latestReceivedImageId,
        filename,
        mime: typeInfo.mime,
        size: buf.length,
        createdAt: Date.now()
      };
      receivedImages.unshift(entry);
      if (receivedImages.length > 200) receivedImages.length = 200;

      broadcastToReceivedClients({ type: 'image_received', image: entry });
      res.json({ ok: true, id: entry.id, filename: entry.filename, size: entry.size });
    } catch (err) {
      res.status(500).json({ ok: false, error: 'save_failed' });
    }
  }
);

app.get('/api/received-images', requireLocalOnly, (req, res) => {
  res.json({ ok: true, dir: RECEIVED_IMAGES_DIR, images: receivedImages });
});

app.get('/api/received-images/:filename', requireLocalOnly, (req, res) => {
  const name = String(req.params.filename || '');
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || path.basename(name) !== name) {
    return res.status(400).send('Invalid filename');
  }
  const mime = EXT_TO_MIME[path.extname(name).toLowerCase()];
  if (!mime) {
    return res.status(400).send('Invalid file type');
  }
  const fullPath = path.join(RECEIVED_IMAGES_DIR, name);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).send('Not found');
  }
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(fullPath);
});

app.delete('/api/received-images/:filename', requireLocalOnly, (req, res) => {
  const name = String(req.params.filename || '');
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || path.basename(name) !== name) {
    return res.status(400).json({ ok: false });
  }
  const fullPath = path.join(RECEIVED_IMAGES_DIR, name);
  try {
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    receivedImages = receivedImages.filter((item) => item.filename !== name);
    broadcastToReceivedClients({ type: 'image_deleted', filename: name });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

// スマホ・PC共通の単一アプリを提供 (/remote へのアクセスも同一アプリへ)
app.get('/remote', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// OSネイティブ操作用 HTTP POST API (WebSocketフォールバック用)
app.post('/api/native', (req, res) => {
  try {
    handleNativeAction(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// QRコード生成キャッシュ（URL不変時は再エンコードをスキップしてCPU負荷を削減）
let cachedLocalQrUrl = '';
let cachedLocalQrDataUrl = '';
let cachedTunnelQrUrl = '';
let cachedTunnelQrDataUrl = '';

app.get('/api/info', async (req, res) => {
  try {
    const primaryIp = getPrimaryIp();
    const allIps = getLocalIpAddresses();
    // 単一Webアプリの共通ルートURL
    const localRemoteUrl = `http://${primaryIp}:${PORT}/`;
    const tunnelRemoteUrl = currentTunnelUrl ? `${currentTunnelUrl}/` : '';

    if (localRemoteUrl !== cachedLocalQrUrl || !cachedLocalQrDataUrl) {
      cachedLocalQrDataUrl = await QRCode.toDataURL(localRemoteUrl, {
        margin: 2,
        width: 260,
        color: { dark: '#181818', light: '#ffffff' }
      });
      cachedLocalQrUrl = localRemoteUrl;
    }
    const localQrDataUrl = cachedLocalQrDataUrl;

    let tunnelQrDataUrl = '';
    if (tunnelRemoteUrl) {
      if (tunnelRemoteUrl !== cachedTunnelQrUrl || !cachedTunnelQrDataUrl) {
        cachedTunnelQrDataUrl = await QRCode.toDataURL(tunnelRemoteUrl, {
          margin: 2,
          width: 260,
          color: { dark: '#181818', light: '#ffffff' }
        });
        cachedTunnelQrUrl = tunnelRemoteUrl;
      }
      tunnelQrDataUrl = cachedTunnelQrDataUrl;
    }

    let mobileCount = 0;
    let pcCount = 0;
    for (const info of clients.values()) {
      if (info.type === 'mobile') mobileCount++;
      if (info.type === 'pc' || info.type === 'pc_host') pcCount++;
    }

    const primaryNicInfo = allIps[0] || null;
    res.json({
      port: PORT,
      primaryIp,
      allIps,
      isReachableLan: primaryNicInfo ? !!primaryNicInfo.isReachableLan : false,
      localRemoteUrl,
      localQrDataUrl,
      tunnelRemoteUrl,
      tunnelQrDataUrl,
      hasTunnel: !!currentTunnelUrl,
      tunnelMode,
      tunnelError: tunnelErrorMessage,
      connectedClients: wss.clients.size,
      mobileCount,
      pcCount,
      sleepPrevention: isKeyEngineReady,
      cameraActive: isCameraActiveNow(),
      latestImageId: latestReceivedImageId
    });
  } catch (err) {
    res.status(500).json({ error: '接続情報の生成に失敗しました' });
  }
});

// ------------------------------------------------------------------------------
// ライブカメラ映像のローカル MJPEG ストリーム中継 (トレイアプリ PiP 用)
// ------------------------------------------------------------------------------
let isCameraStreamActive = false;
let latestCameraJpeg = null;
let cameraOwnerWs = null;
let lastCameraActivityAt = 0;
let hasCameraFrameReceived = false;
let cameraStopCooldownUntil = 0;
const mjpegClients = new Set();
const CAMERA_FRAME_TIMEOUT_MS = 5000;
const CAMERA_START_TIMEOUT_MS = 30000;

function stopCameraStreamState(withCooldown = false) {
  isCameraStreamActive = false;
  latestCameraJpeg = null;
  cameraOwnerWs = null;
  lastCameraActivityAt = 0;
  hasCameraFrameReceived = false;
  if (withCooldown) {
    cameraStopCooldownUntil = Date.now() + 1500;
  }
}

function isCameraActiveNow() {
  if (!isCameraStreamActive) return false;
  const timeoutMs = hasCameraFrameReceived ? CAMERA_FRAME_TIMEOUT_MS : CAMERA_START_TIMEOUT_MS;
  if (Date.now() - lastCameraActivityAt > timeoutMs) {
    stopCameraStreamState(false);
    return false;
  }
  return true;
}

function pushCameraFrameToMjpeg(jpegBuf) {
  latestCameraJpeg = jpegBuf;
  if (mjpegClients.size === 0) return;
  const header = Buffer.from(
    `--wssframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBuf.length}\r\n\r\n`
  );
  const footer = Buffer.from('\r\n');
  for (const clientRes of mjpegClients) {
    try {
      if (clientRes.writableEnded || clientRes.destroyed) {
        mjpegClients.delete(clientRes);
        continue;
      }
      // 受信側で滞留している場合は古いフレームを破棄して遅延蓄積を防止
      if (clientRes.writableNeedDrain || clientRes.writableLength > 65536) {
        continue;
      }
      clientRes.write(header);
      clientRes.write(jpegBuf);
      clientRes.write(footer);
    } catch (e) {
      mjpegClients.delete(clientRes);
    }
  }
}

app.get('/api/camera-stream', (req, res) => {
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }
  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=wssframe',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Connection': 'keep-alive'
  });
  mjpegClients.add(res);
  if (latestCameraJpeg) {
    const header = Buffer.from(
      `--wssframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${latestCameraJpeg.length}\r\n\r\n`
    );
    res.write(header);
    res.write(latestCameraJpeg);
    res.write(Buffer.from('\r\n'));
  }
  req.on('close', () => {
    mjpegClients.delete(res);
  });
});

app.post('/api/camera-stop', (req, res) => {
  stopCameraStreamState(true);
  const stopMsg = JSON.stringify({ type: 'camera_closed_by_host' });
  for (const [sock, inf] of clients.entries()) {
    if (sock.readyState === sock.OPEN && !isPcClientType(inf.type)) {
      try { sock.send(stopMsg); } catch (e) {}
    }
  }
  res.json({ ok: true });
});

// PCシステム診断データの生成（APIおよびWebSocket用共通ロジック）
async function getSystemDiagnosticsData() {
  const cpus = os.cpus();
  const cpuModel = cpus && cpus.length > 0 ? cpus[0].model.trim() : 'Unknown';
  const cpuCores = cpus ? cpus.length : 0;
  const cpuSpeedMhz = cpus && cpus.length > 0 ? cpus[0].speed : 0;
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const uptimeSec = Math.floor(os.uptime());

  // 稼働時間文字列
  const d = Math.floor(uptimeSec / 86400);
  const h = Math.floor((uptimeSec % 86400) / 3600);
  const m = Math.floor((uptimeSec % 3600) / 60);
  const s = Math.floor(uptimeSec % 60);
  const uptimeText = d > 0 ? `${d}d ${h}h ${m}m` : (h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`);

  // タイムゾーン
  let timeZoneText = 'UTC';
  try {
    timeZoneText = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch(e) {}

  const detailedNics = getDetailedNetworkInterfaces();
  const primaryNic = detailedNics.find(n => n.family === 'IPv4' && !n.internal) || {};

  const [storage, publicIp] = await Promise.all([
    getDiskStorageInfo(),
    getPublicIp()
  ]);

  const totalMemGb = (totalMem / (1024 ** 3)).toFixed(1);
  const usedMemGb = (usedMem / (1024 ** 3)).toFixed(1);
  const memUsagePercent = Math.round((usedMem / totalMem) * 100);

  const clockGhz = cpuSpeedMhz > 0 ? (cpuSpeedMhz / 1000).toFixed(2) : '--';
  const clockText = cpuSpeedMhz > 0 ? `${clockGhz} GHz (${cpuSpeedMhz} MHz)` : '--';

  const primaryIp = primaryNic.address || 'localhost';
  const primarySubnet = primaryNic.netmask || '--';
  const primaryMac = primaryNic.mac && primaryNic.mac !== '00:00:00:00:00:00' ? primaryNic.mac.toUpperCase() : '--';

  return {
    ok: true,
    hostname: os.hostname(),
    osPlatform: `${os.platform()} ${os.release()} (${os.arch()})`,
    platform: os.platform(),
    osType: os.type(),
    release: os.release(),
    arch: os.arch(),
    username: os.userInfo ? os.userInfo().username : 'Current User',
    timeZone: timeZoneText,
    uptimeText,
    uptime: uptimeSec,
    cpuModel,
    cpuCores: `${cpuCores} Logical Cores`,
    cpuClock: clockText,
    cpu: {
      model: cpuModel,
      cores: cpuCores,
      clockSpeedMhz: cpuSpeedMhz
    },
    memory: {
      totalBytes: totalMem,
      freeBytes: freeMem,
      usedBytes: usedMem,
      totalGb: totalMemGb,
      usedGb: usedMemGb,
      usagePercent: memUsagePercent
    },
    memUsageText: `${usedMemGb} GB / ${totalMemGb} GB (${memUsagePercent}%)`,
    memUsagePercent,
    storage: storage || {
      totalGb: '--',
      freeGb: '--',
      usedGb: '--',
      usagePercent: 0
    },
    diskUsageText: storage ? `${storage.usedGb} GB / ${storage.totalGb} GB (${storage.usagePercent}%)` : '--',
    diskUsagePercent: storage ? storage.usagePercent : 0,
    network: {
      primaryIp,
      primarySubnet,
      primaryMac,
      primaryAdapter: primaryNic.name || '--',
      publicIp: publicIp || '--',
      interfaces: detailedNics
    },
    localIp: `${primaryIp}${primarySubnet !== '--' ? ' (' + primarySubnet + ')' : ''}`,
    macAddress: primaryMac,
    publicIp: publicIp || '--',
    ips: getLocalIpAddresses()
  };
}

// PCシステム情報取得API (Node.js os/fs標準モジュール、Windows/Mac共通)
app.get('/api/system-info', async (req, res) => {
  try {
    const data = await getSystemDiagnosticsData();
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// PINコード再生成API（無効化・互換ダミー）
app.post('/api/regenerate-pin', (req, res) => {
  res.json({ success: true });
});

// トンネル再取得・リフレッシュAPI
app.post('/api/refresh-tunnel', async (req, res) => {
  try {
    console.log('[Cloudflare] トンネル手動再取得リクエストを受信しました');
    const newUrl = await restartCloudflareTunnel();
    res.json({
      success: true,
      tunnelRemoteUrl: newUrl ? `${newUrl}/` : '',
      hasTunnel: !!newUrl
    });
  } catch (err) {
    res.status(500).json({ error: 'トンネルの再取得に失敗しました' });
  }
});

// ------------------------------------------------------------------------------
// 5. WebSocket通信によるリモコン操作ハンドリング
// ------------------------------------------------------------------------------
const clients = new Map();

function isPcClientType(type) {
  return type === 'pc' || type === 'pc_host';
}

function broadcastStatus() {
  let mobileCount = 0;
  let pcCount = 0;

  for (const info of clients.values()) {
    if (info.type === 'mobile') mobileCount++;
    if (isPcClientType(info.type)) pcCount++;
  }

  const payload = JSON.stringify({
    type: 'status_update',
    mobileCount,
    pcCount,
    totalCount: clients.size,
    timestamp: Date.now()
  });

  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(payload);
    }
  }
}

// トンネル越し・モバイル回線での無通信サイレント切断を検知するハートビート
const wsHeartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      clients.delete(ws);
      try { ws.terminate(); } catch (e) {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 25000);

wss.on('close', () => {
  clearInterval(wsHeartbeatInterval);
});

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const clientInfo = {
    type: 'unknown',
    ip: req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress,
    connectedAt: Date.now(),
    authenticated: true // PIN認証無効化のため常時認証済み
  };
  clients.set(ws, clientInfo);

  // トンネルURLが発行済みであれば接続直後に同期通知
  if (currentTunnelUrl && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({
      type: 'tunnel_update',
      tunnelRemoteUrl: `${currentTunnelUrl}/`,
      hasTunnel: true
    }));
  }

  broadcastStatus();

  ws.on('message', (message, isBinary) => {
    ws.isAlive = true;
    // バイナリ送信されたJPEGフレームをJSONパース無しで直接中継（低遅延）
    if (isBinary) {
      const jpegBuf = Buffer.isBuffer(message) ? message : Buffer.from(message);
      if (jpegBuf.length >= 2 && jpegBuf[0] === 0xff && jpegBuf[1] === 0xd8) {
        // camera_stop 直後に遅れて届いたフレームでPiPが再オープンするのを防止
        if (!isCameraStreamActive && Date.now() < cameraStopCooldownUntil) {
          return;
        }
        isCameraStreamActive = true;
        cameraOwnerWs = ws;
        lastCameraActivityAt = Date.now();
        hasCameraFrameReceived = true;
        pushCameraFrameToMjpeg(jpegBuf);
      }
      return;
    }
    try {
      const data = JSON.parse(message.toString());

      // アプリレベルのレイテンシ・生存確認用ping
      if (data.type === 'ping') {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: data.ts || Date.now() }));
        }
        return;
      }

      if (data.type === 'register') {
        clientInfo.type = data.clientType || 'unknown';
        clientInfo.authenticated = true;
        clients.set(ws, clientInfo);
        ws.send(JSON.stringify({ type: 'auth_success' }));
        console.log(`[WebSocket] クライアント接続: ${clientInfo.type} (${clientInfo.ip})`);
        broadcastStatus();
        return;
      }

      // PINコード認証要求（互換性のため即時成功を返却）
      if (data.type === 'auth') {
        clientInfo.authenticated = true;
        ws.send(JSON.stringify({ type: 'auth_success' }));
        return;
      }

      // システム診断情報のリクエスト（スマホ等からの要求に直接PCの診断データを即答）
      if (data.type === 'request_system_info') {
        getSystemDiagnosticsData().then(diag => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({
              type: 'system_info_data',
              payload: diag
            }));
          }
        });
        return;
      }

      // カメラ配信制御・フレーム中継（トレイPiP用）
      if (data.type === 'camera_start') {
        cameraStopCooldownUntil = 0;
        isCameraStreamActive = true;
        cameraOwnerWs = ws;
        lastCameraActivityAt = Date.now();
        hasCameraFrameReceived = false;
        return;
      }
      if (data.type === 'camera_stop') {
        stopCameraStreamState(true);
        // PC側ブラウザのPiPオーバーレイにも停止通知を中継
        if (!isPcClientType(clientInfo.type)) {
          const stopRaw = JSON.stringify({ type: 'camera_stop', __fromWsRelay: true });
          for (const [sock, inf] of clients.entries()) {
            if (sock !== ws && sock.readyState === sock.OPEN && isPcClientType(inf.type)) {
              sock.send(stopRaw);
            }
          }
        }
        return;
      }
      if (data.type === 'camera_frame' && data.data) {
        if (!isCameraStreamActive && Date.now() < cameraStopCooldownUntil) {
          return;
        }
        isCameraStreamActive = true;
        cameraOwnerWs = ws;
        lastCameraActivityAt = Date.now();
        hasCameraFrameReceived = true;
        const rawB64 = String(data.data);
        const commaIdx = rawB64.indexOf(',');
        const b64 = commaIdx >= 0 ? rawB64.slice(commaIdx + 1) : rawB64;
        if (b64) {
          pushCameraFrameToMjpeg(Buffer.from(b64, 'base64'));
        }
        return;
      }

      // PCホストからのシステム診断データや状態同期を全スマホへリレー
      if (data.type === 'system_info_data' || data.type === 'sync_state' || data.type === 'camera_closed_by_host') {
        const raw = JSON.stringify(data);
        for (const [sock, inf] of clients.entries()) {
          if (sock !== ws && sock.readyState === sock.OPEN && !isPcClientType(inf.type)) {
            sock.send(raw);
          }
        }
        return;
      }

      if (data.type === 'mouse_move' || data.type === 'mouse_click' || 
          data.type === 'mouse_drag' || data.type === 'mouse_scroll' || 
          data.type === 'clipboard' || data.type === 'keyboard_text' || 
          data.type === 'keyboard_key') {
        handleNativeAction(data);
      }

      // スマホから届いた操作メッセージを PC 側クライアントへもリレー送信（WebRTCフォールバック）
      // ※サーバー側で既にOSネイティブ実行しているため、二重実行を防ぐフラグ(__fromWsRelay)を付与
      if (!isPcClientType(clientInfo.type)) {
        if (data.type !== 'mouse_move' && data.type !== 'mouse_scroll') {
          const rawMsg = JSON.stringify({ ...data, __fromWsRelay: true });
          for (const [sock, inf] of clients.entries()) {
            if (sock !== ws && sock.readyState === sock.OPEN && isPcClientType(inf.type)) {
              sock.send(rawMsg);
            }
          }
        }
      }

      if (data.type === 'command') {
        const action = data.action;
        const success = handleNativeAction(data);

        let actionLabel = '';
        if (action === 'next') actionLabel = 'Next Slide';
        else if (action === 'prev') actionLabel = 'Previous Slide';
        else if (action === 'first') actionLabel = 'First Slide [Home]';
        else if (action === 'last') actionLabel = 'Last Slide [End]';
        else if (action === 'black') actionLabel = 'Blank Screen (Black)';
        else if (action === 'white') actionLabel = 'Blank Screen (White)';
        else if (action === 'pointer') actionLabel = 'Laser Pointer [L]';
        else if (action === 'vol_up') actionLabel = 'Volume Up';
        else if (action === 'vol_down') actionLabel = 'Volume Down';
        else if (action === 'vol_mute') actionLabel = 'Volume Mute';
        else if (action === 'play_pause') actionLabel = 'Play / Pause [Space]';
        else if (action === 'start_slideshow') actionLabel = 'Start Slideshow [F5]';
        else if (action === 'exit_slideshow') actionLabel = 'Exit Slideshow [Esc]';

        const logPayload = JSON.stringify({
          type: 'action_log',
          action,
          actionLabel,
          success,
          timestamp: Date.now(),
          clientIp: clientInfo.ip
        });

        for (const [socket, info] of clients.entries()) {
          if (socket.readyState === socket.OPEN && isPcClientType(info.type)) {
            socket.send(logPayload);
          }
        }

        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({
            type: 'command_ack',
            action,
            success,
            timestamp: Date.now()
          }));
        }
      }
    } catch (err) {
      console.error('[WebSocket] メッセージ解析エラー:', err);
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    if (cameraOwnerWs === ws) {
      stopCameraStreamState(false);
    }
    console.log(`[WebSocket] クライアント切断 (${clientInfo.type})`);
    broadcastStatus();
  });

  ws.on('error', (err) => {
    console.error('[WebSocket] エラー:', err);
  });
});

async function shutdownServer() {
  if (engineProcess) {
    try { engineProcess.stdin.write('QUIT\n'); engineProcess.kill(); } catch (e) {}
  }
  await stopActiveTunnel();
  process.exit(0);
}

process.on('SIGINT', shutdownServer);
process.on('SIGTERM', shutdownServer);
process.on('unhandledRejection', (reason) => {
  console.error('[Server] 未処理のPromise拒否を捕捉しました:', reason?.message || reason);
});

// ------------------------------------------------------------------------------
// 6. サーバーリッスン開始
// ------------------------------------------------------------------------------
server.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalIpAddresses();
  const primaryIp = ips.length > 0 ? ips[0].address : 'localhost';
  const isReachableLan = ips.length > 0 ? !!ips[0].isReachableLan : false;
  const localUrl = `http://${primaryIp}:${PORT}/`;
  console.log('================================================================');
  console.log(`  WebSlideSwitch サーバーが起動しました (${process.platform})`);
  console.log(`  ローカルURL:    http://localhost:${PORT}`);
  console.log(`  Wi-Fi接続URL:   ${localUrl}`);
  if (!isReachableLan) {
    console.log('  ※ 現在のネットワークはLAN直結が制限される環境(例: テザリング/464XLAT)の可能性があります。');
    console.log('     スマホ接続には自動発行される Cloudflare Tunnel URL をご利用ください。');
  }
  console.log('================================================================');
  QRCode.toString(localUrl, { type: 'terminal', small: true }, (err, qr) => {
    if (!err && qr) {
      console.log('  【同じWi-Fiに接続しているスマホ用QRコード】:');
      console.log(qr);
    }
  });
});
