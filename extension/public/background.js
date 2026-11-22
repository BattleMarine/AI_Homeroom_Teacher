// 사용자 아이콘 클릭을 받은 워커가 같은 탭에 사이드패널을 연다.
importScripts("reminder.js");
chrome.action.onClicked.addListener((tab) => {
  if (tab.id === undefined) return;
  void chrome.sidePanel.open({ tabId: tab.id }).then(() => chrome.runtime.sendMessage("panel-opened").catch(() => {})).catch(() => {
    console.warn("이 탭에서 사이드패널을 열지 못했습니다.");
  });
});
