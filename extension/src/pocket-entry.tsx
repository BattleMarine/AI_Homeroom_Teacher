import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Pocket } from "./main";

const root = document.getElementById("root");
if (root && window.parent !== window) {
  let activeNonce: string | null = null;
  const receive = (event: MessageEvent) => {
    if (!event.isTrusted || event.source !== window.parent || event.origin !== "https://moca.ajou.ac.kr" ||
        typeof event.data?.nonce !== "string") return;
    if (activeNonce) {
      if (event.data.type === "ai-homeroom-pocket-reopen" && event.data.nonce === activeNonce) {
        const launcher = document.querySelector<HTMLButtonElement>("button#launcher");
        if (launcher && !launcher.hidden) launcher.click();
      }
      return;
    }
    if (event.data.type !== "ai-homeroom-pocket-open") return;
    const nonce = event.data.nonce;
    const chromeApi = (globalThis as { chrome?: { runtime?: { sendMessage(message: unknown): Promise<{ok?: boolean}> } } }).chrome;
    void chromeApi?.runtime?.sendMessage({ type: "pocket-authorize", nonce }).then(result => {
      if (result?.ok && !activeNonce) {
        activeNonce = nonce;
        createRoot(root).render(<StrictMode><Pocket /></StrictMode>);
      }
    }).catch(() => {});
  };
  window.addEventListener("message", receive);
}
