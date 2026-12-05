/**
 * WebSlideSwitch WebExtension - ページ側ブリッジ (Firefox / Chrome 両対応)
 *
 * WebSlideSwitch のWebページと拡張機能バックグラウンドを window.postMessage で中継する。
 */

(function () {
  const ext = globalThis.browser || globalThis.chrome;
  if (!ext || !ext.runtime) return;

  // WebSlideSwitch アプリ画面（#hostView または #remoteArea を持つページ）でのみ動作
  const isWssApp = Boolean(document.getElementById("hostView") || document.getElementById("remoteArea"));
  if (!isWssApp) return;

  function safeSendMessage(msg, callback) {
    try {
      if (!ext.runtime || !ext.runtime.id) return;
      const result = ext.runtime.sendMessage(msg, (res) => {
        if (ext.runtime.lastError) return;
        if (callback) callback(res);
      });
      // Firefox Promise 戻り値形式のエラー抑制
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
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
      window.postMessage({ source: "wss-extension", type: "WSS_EXT_READY" }, "*");
      safeSendMessage({ type: "WSS_REGISTER_HOST" });
    } else if (data.type === "WSS_EXT_ACTION" && data.payload) {
      safeSendMessage({ type: "WSS_EXT_ACTION", payload: data.payload });
    }
  });
})();
