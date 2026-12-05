/**
 * WebSlideSwitch Chrome拡張機能 - ページ側ブリッジ (Content Script)
 *
 * WebSlideSwitch のWebページと拡張機能バックグラウンドを window.postMessage で中継する。
 */

(function () {
  // WebSlideSwitch アプリ画面（#hostView または #remoteArea を持つページ）でのみ動作
  const isWssApp = Boolean(document.getElementById("hostView") || document.getElementById("remoteArea"));
  if (!isWssApp) return;

  function safeSendMessage(msg, callback) {
    try {
      if (!chrome.runtime || !chrome.runtime.id) return;
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) return;
        if (callback) callback(res);
      });
    } catch (e) {}
  }

  // 即座にページ側へ拡張機能の存在を通知し、バックグラウンドへホストタブ登録を送信
  window.postMessage({ source: "wss-extension", type: "WSS_EXT_READY" }, "*");
  safeSendMessage({ type: "WSS_REGISTER_HOST" });

  // ページ側からのメッセージを受信してバックグラウンドへ転送
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;
    const data = event.data;
    if (data.source !== "wss-app") return;

    if (data.type === "WSS_PING") {
      safeSendMessage({ type: "WSS_REGISTER_HOST" }, () => {
        window.postMessage({ source: "wss-extension", type: "WSS_EXT_READY" }, "*");
      });
    } else if (data.type === "WSS_EXT_ACTION" && data.payload) {
      safeSendMessage({ type: "WSS_EXT_ACTION", payload: data.payload });
    }
  });
})();

