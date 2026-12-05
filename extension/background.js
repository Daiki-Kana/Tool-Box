/**
 * WebSlideSwitch Chrome拡張機能 - バックグラウンド Service Worker
 *
 * WebSlideSwitch（ホストタブ）から受け取った操作コマンドを、
 * 別タブで開かれているスライド（Googleスライド / Canva / Web版PowerPoint / PDF等）へ送信する。
 */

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
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (tabId === hostTabId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.url && !tab.url.startsWith("chrome://") && !tab.url.startsWith("chrome-extension://")) {
      lastSlideTabId = tabId;
    }
  } catch (e) {}
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === hostTabId) hostTabId = null;
  if (tabId === lastSlideTabId) lastSlideTabId = null;
  attachedDebuggerTabs.delete(tabId);
});

chrome.debugger.onDetach.addListener((source) => {
  if (source && typeof source.tabId === "number") {
    attachedDebuggerTabs.delete(source.tabId);
  }
});

/**
 * 操作対象となるスライドタブを特定する
 * @returns {Promise<number|null>}
 */
async function resolveTargetSlideTabId() {
  // 1. 現在フォーカスされているウィンドウのアクティブタブがホスト自身でなければ最優先で使用
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (
      activeTab &&
      activeTab.id !== hostTabId &&
      activeTab.url &&
      !activeTab.url.startsWith("chrome://") &&
      !activeTab.url.startsWith("chrome-extension://")
    ) {
      lastSlideTabId = activeTab.id;
      return activeTab.id;
    }
  } catch (e) {}

  // 2. 直前にアクティブだった通常タブが有効ならそれを使用
  if (lastSlideTabId !== null && lastSlideTabId !== hostTabId) {
    try {
      const tab = await chrome.tabs.get(lastSlideTabId);
      if (tab && tab.id) return tab.id;
    } catch (e) {
      lastSlideTabId = null;
    }
  }

  // 3. フォールバック: スライド系URLまたは直近の通常タブを検索
  try {
    const allTabs = await chrome.tabs.query({});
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
        !t.url.startsWith("chrome-extension://")
    );
    return fallback ? fallback.id : null;
  } catch (e) {
    return null;
  }
}

/**
 * chrome.debugger を用いて信頼済みキーイベント (isTrusted: true) を送信
 * @param {number} tabId
 * @param {{ key: string, code: string, keyCode: number }} keyDef
 */
async function dispatchTrustedKey(tabId, keyDef) {
  const target = { tabId };
  if (!attachedDebuggerTabs.has(tabId)) {
    try {
      await chrome.debugger.attach(target, "1.3");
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

  await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
    type: "keyDown",
    ...baseParams
  });
  await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
    type: "keyUp",
    ...baseParams
  });
}

/**
 * chrome.debugger が使えない場合のフォールバック（ページ内DOMイベント＆ボタンクリック）
 */
async function dispatchDomFallbackKey(tabId, keyDef, action) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (def, act) => {
      const targetEl = document.activeElement || document.body || document.documentElement;
      const evtInit = {
        key: def.key,
        code: def.code,
        keyCode: def.keyCode,
        which: def.keyCode,
        bubbles: true,
        cancelable: true
      };
      targetEl.dispatchEvent(new KeyboardEvent("keydown", evtInit));
      targetEl.dispatchEvent(new KeyboardEvent("keyup", evtInit));

      // Googleスライドプレゼン時のクリック補助（右矢印の次へ相当）
      if (act === "next" && location.hostname.includes("docs.google.com")) {
        const nextBtn = document.querySelector(".punch-viewer-nav-next, [aria-label='Next'], [aria-label='次へ']");
        if (nextBtn) nextBtn.click();
      } else if (act === "prev" && location.hostname.includes("docs.google.com")) {
        const prevBtn = document.querySelector(".punch-viewer-nav-prev, [aria-label='Previous'], [aria-label='前へ']");
        if (prevBtn) prevBtn.click();
      }
    },
    args: [keyDef, action]
  });
}

/**
 * ページ内仮想レーザーポインター（トラックパッド操作の軽量可視化）
 */
async function handleVirtualPointer(tabId, payload) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (data) => {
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

        // クリック位置の要素をクリック実行（スライド内リンクや次へクリックに対応）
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
    args: [payload]
  });
}

// Content Bridge からのメッセージ受信
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
          await dispatchTrustedKey(targetTabId, keyDef);
          sendResponse({ ok: true, via: "debugger", targetTabId });
        } catch (err) {
          try {
            await dispatchDomFallbackKey(targetTabId, keyDef, payload.action);
            sendResponse({ ok: true, via: "dom_fallback", targetTabId });
          } catch (e2) {
            sendResponse({ ok: false, error: e2.message });
          }
        }
        return;
      }

      if (payload.type === "keyboard_key") {
        const keyDef = SPECIAL_KEY_MAP[String(payload.key || "").toUpperCase()];
        if (keyDef) {
          try {
            await dispatchTrustedKey(targetTabId, keyDef);
            sendResponse({ ok: true, via: "debugger" });
          } catch (err) {
            await dispatchDomFallbackKey(targetTabId, keyDef, "");
            sendResponse({ ok: true, via: "dom_fallback" });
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

