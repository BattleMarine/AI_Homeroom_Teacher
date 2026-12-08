// MOCA의 런처를 활성화하거나 같은 탭에 네이티브 사이드패널을 연다.
importScripts("reminder.js");
const mocaOrigin = "https://moca.ajou.ac.kr";
const pocketUrl = chrome.runtime.getURL("pocket.html");
const pendingPocket = new Map();
chrome.tabs.onRemoved.addListener(tabId => pendingPocket.delete(tabId));
// 입력 초안만 세션에 보관한다. 직렬 처리와 소유권으로 이전 패널의 늦은 쓰기를 차단한다.
const draftKey = "study-chat-draft";
let draftOperations = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !(sender.url?.startsWith(chrome.runtime.getURL("index.html")) || sender.url?.startsWith(chrome.runtime.getURL("pocket.html"))) || message?.type !== "study-chat-draft") return;
  const operation = draftOperations.then(async () => {
    const storage = chrome.storage.session;
    if (!storage) throw Error();
    if (message.action === "clear-student") { await storage.remove(draftKey); return { ok: true }; }
    if (typeof message.studentId !== "string" || !message.studentId || typeof message.owner !== "string" || !message.owner) throw Error();
    const stored = (await storage.get(draftKey))[draftKey];
    if (message.action === "open") {
      const text = stored?.studentId === message.studentId && typeof stored.text === "string" && stored.text.length <= 4000 ? stored.text : "";
      await storage.set({ [draftKey]: { studentId: message.studentId, owner: message.owner, text } });
      return { ok: true, text };
    }
    if (message.action !== "set" || stored?.owner !== message.owner || stored.studentId !== message.studentId
        || typeof message.text !== "string" || message.text.length > 4000) throw Error();
    await storage.set({ [draftKey]: { studentId: message.studentId, owner: message.owner, text: message.text } });
    return { ok: true };
  });
  draftOperations = operation.catch(() => {});
  operation.then(reply, () => reply({ ok: false }));
  return true;
});
function openNative(tabId) {
  return chrome.sidePanel.open({ tabId }).then(() => chrome.runtime.sendMessage("panel-opened").catch(() => {}));
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.tab?.id === undefined) return;
  const tabId = sender.tab.id;
  if (message?.type === "pocket-launch") {
    if (sender.frameId !== 0 || sender.origin !== mocaOrigin) return;
    const pending = { nonce: crypto.randomUUID(), expires: Date.now() + 5000 };
    pendingPocket.set(tabId, pending);
    setTimeout(() => {
      if (pendingPocket.get(tabId) === pending) pendingPocket.delete(tabId);
    }, 5000);
    reply({ nonce: pending.nonce });
    return;
  }
  if (message?.type === "pocket-authorize") {
    const expected = pendingPocket.get(tabId);
    const ok = sender.url === pocketUrl &&
      Number.isInteger(sender.frameId) && sender.frameId > 0 && expected && expected.nonce === message.nonce && expected.expires > Date.now();
    if (ok) pendingPocket.delete(tabId);
    reply({ ok: !!ok });
    return;
  }
  if (message?.type !== "pocket-native-fallback" || sender.frameId !== 0 || sender.origin !== mocaOrigin) return;
  openNative(tabId).then(() => reply({ ok: true }), () => reply({ ok: false }));
  return true;
});
chrome.action.onClicked.addListener((tab) => {
  if (tab.id === undefined) return;
  let moca = false;
  try { moca = new URL(tab.url).origin === mocaOrigin; } catch {}
  if (moca) {
    void chrome.tabs.sendMessage(tab.id, { type: "pocket-toolbar-open" }, { frameId: 0 }).catch(() => null)
      .then(result => { if (!result?.handled) return openNative(tab.id); })
      .catch(() => console.warn("담임 화면을 열지 못했습니다."));
    return;
  }
  void openNative(tab.id).catch(() => {
    console.warn("이 탭에서 사이드패널을 열지 못했습니다.");
  });
});
