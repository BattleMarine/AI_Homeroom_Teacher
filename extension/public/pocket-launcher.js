(() => {
  const mocaOrigin = "https://moca.ajou.ac.kr";
  if (location.origin !== mocaOrigin || window.top !== window) return;

  const launcher = document.createElement("button");
  launcher.id = "ai-homeroom-pocket-launcher";
  launcher.type = "button";
  launcher.textContent = "✦  AI 담임";
  launcher.setAttribute("aria-label", "AI 담임 열기");
  Object.assign(launcher.style, {
    position: "fixed", right: "18px", bottom: "clamp(8px, calc(100dvh - 75px), 70px)", zIndex: "2147483647",
    maxWidth: "calc(100vw - 36px)",
    border: "1px solid #b2c7e3", borderRadius: "24px", padding: "10px 16px",
    background: "#fff", color: "#203c65", boxShadow: "0 4px 16px #192f4838",
    font: '700 14px/1.4 system-ui, "Malgun Gothic", sans-serif', cursor: "pointer",
  });
  document.documentElement.append(launcher);

  const pocketUrl = chrome.runtime.getURL("pocket.html");
  const extensionOrigin = pocketUrl.slice(0, pocketUrl.lastIndexOf("/"));
  let frame;
  let nonce;
  let bootTimeout;
  let opening = false;
  let ready = false;
  let fallback = false;
  const sizes = {
    folded: { width: "min(220px, calc(100vw - 20px))", height: "min(65px, calc(100dvh - 18px))", bottom: "clamp(8px, calc(100dvh - 75px), 70px)" },
    open: { width: "min(355px, calc(100vw - 20px))", height: "min(610px, calc(100dvh - 28px))", bottom: "10px" },
    expanded: { width: "min(620px, calc(100vw - 20px))", height: "min(760px, calc(100dvh - 28px))", bottom: "10px" },
  };

  function showFallback() {
    frame?.remove();
    frame = undefined;
    nonce = undefined;
    ready = false;
    fallback = true;
    launcher.textContent = "AI 담임 사이드패널 열기";
    launcher.setAttribute("aria-label", launcher.textContent);
    launcher.hidden = false;
  }

  async function open() {
    if (frame?.isConnected) {
      if (ready) frame.contentWindow?.postMessage({ type: "ai-homeroom-pocket-reopen", nonce }, extensionOrigin);
      return;
    }
    if (opening) return;
    opening = true;
    clearTimeout(bootTimeout);
    try {
      const authorization = await chrome.runtime.sendMessage({ type: "pocket-launch" });
      if (typeof authorization?.nonce !== "string") throw new Error();
      nonce = authorization.nonce;
      ready = false;
      frame = document.createElement("iframe");
      frame.id = "ai-homeroom-pocket-host";
      frame.title = "AI 담임";
      frame.src = pocketUrl;
      Object.assign(frame.style, {
        position: "fixed", right: "10px", zIndex: "2147483647", ...sizes.open,
        border: "0", background: "transparent", colorScheme: "normal",
      });
      const createdFrame = frame;
      frame.addEventListener("load", () => {
        if (frame === createdFrame) frame.contentWindow?.postMessage({ type: "ai-homeroom-pocket-open", nonce }, extensionOrigin);
      }, { once: true });
      launcher.hidden = true;
      document.documentElement.append(frame);
      bootTimeout = setTimeout(showFallback, 5000);
    } catch {
      showFallback();
    } finally {
      opening = false;
    }
  }

  window.addEventListener("message", event => {
    if (!frame || !event.isTrusted || event.source !== frame.contentWindow || event.origin !== extensionOrigin ||
        event.data?.type !== "ai-homeroom-pocket-size") return;
    const mode = event.data.mode;
    if (mode !== "folded" && mode !== "open" && mode !== "expanded") return;
    ready = true;
    clearTimeout(bootTimeout);
    Object.assign(frame.style, sizes[mode]);
  });

  launcher.addEventListener("click", async event => {
    if (!event.isTrusted) return;
    if (!fallback) {
      void open();
      return;
    }
    const result = await chrome.runtime.sendMessage({ type: "pocket-native-fallback" }).catch(() => null);
    if (!result?.ok) {
      launcher.textContent = "열지 못했어요. 사이드패널 다시 열기";
      launcher.setAttribute("aria-label", launcher.textContent);
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== "pocket-toolbar-open" || sender.id !== chrome.runtime.id || sender.tab) return;
    reply({ handled: !fallback });
    if (!fallback) void open();
  });
})();
