/**
 * WebSlideSwitch WebExtension - バックグラウンド (Firefox / Chrome 両対応)
 *
 * WebSlideSwitch（ホストタブ）から受け取った操作コマンドを、
 * 別タブで開かれているスライド（Googleスライド / Canva / Web版PowerPoint / PDF等）へ送信する。
 */

const ext = globalThis.browser || globalThis.chrome;
const hasDebugger = Boolean(ext && ext.debugger && typeof ext.debugger.attach === "function");

let hostTabId = null;
let lastSlideTabId = null;
const attachedDebuggerTabs = new Set();

// スライド操作アクションからキーボードイベント定義へのマッピング
const ACTION_KEY_MAP = {
  next: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  prev: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  first: { key: "Home", code: "Home", keyCode: 36 },
  last: { key: "End", code: "End", keyCode: 35 },
  black: { key: "b", code: "KeyB", keyCode: 66 },
  white: { key: "w", code: "KeyW", keyCode: 87 },
  pointer: { key: "l", code: "KeyL", keyCode: 76 },
  play_pause: { key: " ", code: "Space", keyCode: 32 },
  start_slideshow: { key: "F5", code: "F5", keyCode: 116 },
  exit_slideshow: { key: "Escape", code: "Escape", keyCode: 27 }
};

const SPECIAL_KEY_MAP = {
  ENTER: { key: "Enter", code: "Enter", keyCode: 13 },
  BACKSPACE: { key: "Backspace", code: "Backspace", keyCode: 8 },
  TAB: { key: "Tab", code: "Tab", keyCode: 9 },
  ESC: { key: "Escape", code: "Escape", keyCode: 27 },
  UP: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  DOWN: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  LEFT: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  RIGHT: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 }
};

// タブ切り替え時に直前のスライド候補タブを記録
ext.tabs.onActivated.addListener(async ({ tabId }) => {
  if (tabId === hostTabId) return;
  try {
    const tab = await ext.tabs.get(tabId);
    if (
      tab &&
      tab.url &&
      !tab.url.startsWith("chrome://") &&
      !tab.url.startsWith("about:") &&
      !tab.url.startsWith("moz-extension://") &&
      !tab.url.startsWith("chrome-extension://")
    ) {
      lastSlideTabId = tabId;
    }
  } catch (e) {}
});

ext.tabs.onRemoved.addListener((tabId) => {
  if (tabId === hostTabId) hostTabId = null;
  if (tabId === lastSlideTabId) lastSlideTabId = null;
  attachedDebuggerTabs.delete(tabId);
});

if (hasDebugger && ext.debugger.onDetach) {
  ext.debugger.onDetach.addListener((source) => {
    if (source && typeof source.tabId === "number") {
      attachedDebuggerTabs.delete(source.tabId);
    }
  });
}

/**
 * 操作対象となるスライドタブを特定する
 * @returns {Promise<number|null>}
 */
async function resolveTargetSlideTabId() {
  // 1. 現在フォーカスされているウィンドウのアクティブタブがホスト自身でなければ最優先で使用
  try {
    const [activeTab] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
    if (
      activeTab &&
      activeTab.id !== hostTabId &&
      activeTab.url &&
      !activeTab.url.startsWith("chrome://") &&
      !activeTab.url.startsWith("about:") &&
      !activeTab.url.startsWith("moz-extension://") &&
      !activeTab.url.startsWith("chrome-extension://")
    ) {
      lastSlideTabId = activeTab.id;
      return activeTab.id;
    }
  } catch (e) {}

  // 2. 直前にアクティブだった通常タブが有効ならそれを使用
  if (lastSlideTabId !== null && lastSlideTabId !== hostTabId) {
    try {
      const tab = await ext.tabs.get(lastSlideTabId);
      if (tab && tab.id) return tab.id;
    } catch (e) {
      lastSlideTabId = null;
    }
  }

  // 3. フォールバック: スライド系URLまたは直近の通常タブを検索
  try {
    const allTabs = await ext.tabs.query({});
    const slidePatterns = [
      "docs.google.com/presentation",
      "canva.com",
      "onedrive.live.com",
      "sharepoint.com",
      "figma.com",
      "speakerdeck.com",
      "slideshare.net",
      ".pdf"
    ];
    const preferred = allTabs.find(
      (t) =>
        t.id !== hostTabId &&
        t.url &&
        slidePatterns.some((pat) => t.url.toLowerCase().includes(pat))
    );
    if (preferred) return preferred.id;

    const fallback = allTabs.find(
      (t) =>
        t.id !== hostTabId &&
        t.url &&
        !t.url.startsWith("chrome://") &&
        !t.url.startsWith("about:") &&
        !t.url.startsWith("moz-extension://") &&
        !t.url.startsWith("chrome-extension://")
    );
    return fallback ? fallback.id : null;
  } catch (e) {
    return null;
  }
}

/**
 * Chrome向け: chrome.debugger を用いた信頼済みキーイベント送信
 */
async function dispatchTrustedKey(tabId, keyDef) {
  if (!hasDebugger) {
    throw new Error("debugger_unavailable");
  }
  const target = { tabId };
  if (!attachedDebuggerTabs.has(tabId)) {
    try {
      await ext.debugger.attach(target, "1.3");
      attachedDebuggerTabs.add(tabId);
    } catch (attachErr) {
      if (!String(attachErr?.message || "").includes("Another debugger")) {
        throw attachErr;
      }
      attachedDebuggerTabs.add(tabId);
    }
  }

  const baseParams = {
    key: keyDef.key,
    code: keyDef.code,
    windowsVirtualKeyCode: keyDef.keyCode,
    nativeVirtualKeyCode: keyDef.keyCode
  };

  await ext.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
    type: "keyDown",
    ...baseParams
  });
  await ext.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
    type: "keyUp",
    ...baseParams
  });
}

/**
 * MV2 (tabs.executeScript) と MV3 (scripting.executeScript) の両方でスクリプトを実行する共通ヘルパー
 */
async function executeScriptInTab(tabId, func, args = [], allFrames = false) {
  if (ext.scripting && typeof ext.scripting.executeScript === "function") {
    return ext.scripting.executeScript({
      target: { tabId, allFrames },
      func,
      args
    });
  }
  const serializedArgs = JSON.stringify(args);
  const code = `(${func.toString()}).apply(null, ${serializedArgs});`;
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = ext.tabs.executeScript(tabId, { code, allFrames }, (results) => {
        if (ext.runtime && ext.runtime.lastError) {
          reject(new Error(ext.runtime.lastError.message));
        } else {
          resolve(results);
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(resolve).catch(reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Firefox / フォールバック向け: allFrames: true による DOM ボタンクリック ＋ キーイベント送信
 */
async function dispatchDomSlideAction(tabId, keyDef, action) {
  await executeScriptInTab(
    tabId,
    (def, act) => {
      // 1. 暗転（black / white）は全画面オーバーレイでも確実にトグル可能にする
      if (act === "black" || act === "white") {
        if (window === window.top) {
          const ID = "wss-ext-blank-overlay";
          const existing = document.getElementById(ID);
          const color = act === "black" ? "#000000" : "#ffffff";
          if (existing && existing.dataset.color === color) {
            existing.remove();
            return;
          }
          if (existing) existing.remove();
          const ov = document.createElement("div");
          ov.id = ID;
          ov.dataset.color = color;
          Object.assign(ov.style, {
            position: "fixed",
            inset: "0",
            backgroundColor: color,
            zIndex: "2147483646",
            pointerEvents: "none"
          });
          document.documentElement.appendChild(ov);
        }
        return;
      }

      // 2. Googleスライド / Canva のナビゲーションボタンを優先検索してクリック
      const clickMatchingButton = (selectors) => {
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el && typeof el.click === "function") {
            el.click();
            return true;
          }
        }
        return false;
      };

      const host = location.hostname;
      if (act === "next") {
        if (host.includes("docs.google.com")) {
          if (
            clickMatchingButton([
              ".punch-viewer-nav-next",
              "[aria-label='Next']",
              "[aria-label='次へ']",
              "[data-tooltip='Next']",
              "[data-tooltip='次へ']"
            ])
          ) {
            return;
          }
        } else if (host.includes("canva.com")) {
          if (
            clickMatchingButton([
              "button[aria-label*='Next']",
              "button[aria-label*='next']",
              "button[aria-label*='次のページ']",
              "button[aria-label*='次へ']"
            ])
          ) {
            return;
          }
        }
      } else if (act === "prev") {
        if (host.includes("docs.google.com")) {
          if (
            clickMatchingButton([
              ".punch-viewer-nav-prev",
              "[aria-label='Previous']",
              "[aria-label='前へ']",
              "[data-tooltip='Previous']",
              "[data-tooltip='前へ']"
            ])
          ) {
            return;
          }
        } else if (host.includes("canva.com")) {
          if (
            clickMatchingButton([
              "button[aria-label*='Previous']",
              "button[aria-label*='previous']",
              "button[aria-label*='前のページ']",
              "button[aria-label*='前へ']"
            ])
          ) {
            return;
          }
        }
      }

      // 3. 汎用 KeyboardEvent 送信（document / activeElement 双方に発火）
      const targetEl = document.activeElement || document.body || document.documentElement;
      const evtInit = {
        key: def.key,
        code: def.code,
        keyCode: def.keyCode,
        which: def.keyCode,
        bubbles: true,
        cancelable: true
      };
      if (targetEl) {
        targetEl.dispatchEvent(new KeyboardEvent("keydown", evtInit));
        targetEl.dispatchEvent(new KeyboardEvent("keyup", evtInit));
      }
      document.dispatchEvent(new KeyboardEvent("keydown", evtInit));
      document.dispatchEvent(new KeyboardEvent("keyup", evtInit));
    },
    [keyDef, action],
    true
  );
}

/**
 * ページ内仮想レーザーポインター（トラックパッド操作の軽量可視化）
 */
async function handleVirtualPointer(tabId, payload) {
  await executeScriptInTab(
    tabId,
    (data) => {
      const ID = "wss-virtual-laser-pointer";
      let dot = document.getElementById(ID);
      if (!dot) {
        dot = document.createElement("div");
        dot.id = ID;
        Object.assign(dot.style, {
          position: "fixed",
          left: "50vw",
          top: "50vh",
          width: "16px",
          height: "16px",
          marginLeft: "-8px",
          marginTop: "-8px",
          borderRadius: "50%",
          background: "radial-gradient(circle, #ffffff 0%, #ff2e2e 45%, rgba(255, 46, 46, 0) 75%)",
          boxShadow: "0 0 12px rgba(255, 46, 46, 0.9)",
          pointerEvents: "none",
          zIndex: "2147483647",
          transition: "opacity 0.25s ease",
          opacity: "0"
        });
        dot.dataset.px = String(window.innerWidth * 0.5);
        dot.dataset.py = String(window.innerHeight * 0.5);
        document.documentElement.appendChild(dot);
      }

      if (window.__wssPointerHideTimer) {
        clearTimeout(window.__wssPointerHideTimer);
      }

      if (data.type === "mouse_move") {
        const curX = parseFloat(dot.dataset.px || String(window.innerWidth * 0.5));
        const curY = parseFloat(dot.dataset.py || String(window.innerHeight * 0.5));
        const nextX = Math.max(0, Math.min(window.innerWidth, curX + (Number(data.dx) || 0)));
        const nextY = Math.max(0, Math.min(window.innerHeight, curY + (Number(data.dy) || 0)));
        dot.dataset.px = String(nextX);
        dot.dataset.py = String(nextY);
        dot.style.left = `${nextX}px`;
        dot.style.top = `${nextY}px`;
        dot.style.opacity = "1";
      } else if (data.type === "mouse_click") {
        const x = parseFloat(dot.dataset.px || String(window.innerWidth * 0.5));
        const y = parseFloat(dot.dataset.py || String(window.innerHeight * 0.5));
        dot.style.opacity = "1";

        if (data.button !== "right") {
          const el = document.elementFromPoint(x, y);
          if (el && typeof el.click === "function") {
            el.click();
          }
        }
      }

      window.__wssPointerHideTimer = setTimeout(() => {
        if (dot) dot.style.opacity = "0";
      }, 3000);
    },
    [payload],
    false
  );
}

// Content Bridge からのメッセージ受信
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "WSS_REGISTER_HOST") {
    if (sender && sender.tab && typeof sender.tab.id === "number") {
      hostTabId = sender.tab.id;
    }
    sendResponse({ ok: true, hostTabId });
    return false;
  }

  if (message.type === "WSS_EXT_ACTION") {
    if (sender && sender.tab && typeof sender.tab.id === "number") {
      hostTabId = sender.tab.id;
    }
    const payload = message.payload;
    if (!payload) {
      sendResponse({ ok: false });
      return false;
    }

    (async () => {
      const targetTabId = await resolveTargetSlideTabId();
      if (!targetTabId) {
        sendResponse({ ok: false, reason: "no_target_tab" });
        return;
      }

      if (payload.type === "command") {
        const keyDef = ACTION_KEY_MAP[payload.action];
        if (!keyDef) {
          sendResponse({ ok: false, reason: "unsupported_action" });
          return;
        }
        try {
          if (hasDebugger) {
            await dispatchTrustedKey(targetTabId, keyDef);
            sendResponse({ ok: true, via: "debugger", targetTabId });
            return;
          }
        } catch (err) {
          // debugger不可時はDOMフォールバックへ進む
        }

        try {
          await dispatchDomSlideAction(targetTabId, keyDef, payload.action);
          sendResponse({ ok: true, via: "dom_action", targetTabId });
        } catch (e2) {
          sendResponse({ ok: false, error: e2.message });
        }
        return;
      }

      if (payload.type === "keyboard_key") {
        const keyDef = SPECIAL_KEY_MAP[String(payload.key || "").toUpperCase()];
        if (keyDef) {
          try {
            if (hasDebugger) {
              await dispatchTrustedKey(targetTabId, keyDef);
              sendResponse({ ok: true, via: "debugger" });
              return;
            }
          } catch (err) {}

          try {
            await dispatchDomSlideAction(targetTabId, keyDef, "");
            sendResponse({ ok: true, via: "dom_action" });
          } catch (e2) {
            sendResponse({ ok: false, error: e2.message });
          }
        } else {
          sendResponse({ ok: false });
        }
        return;
      }

      if (payload.type === "mouse_move" || payload.type === "mouse_click") {
        try {
          await handleVirtualPointer(targetTabId, payload);
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        return;
      }

      sendResponse({ ok: false });
    })();

    return true; // 非同期レスポンスを維持
  }

  return false;
});
