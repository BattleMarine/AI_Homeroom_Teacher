declare const __EXTENSION_TEST_VIDEO_URL__: string;
type TestChrome = { tabs: { query(value: { active: true; currentWindow: true }): Promise<Array<{ id?: number; url?: string }>> };
  scripting: { executeScript(value: { target: { tabId: number }; func: (expected: string) => number | null; args: [string] }): Promise<Array<{ result?: number | null }>> } };

/** 주입 함수는 지정한 테스트 페이지의 video 위치만 읽는다. */
function readTestVideo(expected: string): number | null {
  if (location.href !== expected) return null;
  const videos = document.querySelectorAll("video");
  if (videos.length !== 1 || !Number.isFinite(videos[0].currentTime) || videos[0].currentTime < 0) return null;
  return Math.floor(videos[0].currentTime);
}
export const testVideoEnabled = !!__EXTENSION_TEST_VIDEO_URL__;
export async function readTestVideoPosition(): Promise<number> {
  const browser = (globalThis as typeof globalThis & { chrome?: TestChrome }).chrome;
  if (!testVideoEnabled || !browser?.tabs || !browser.scripting) throw new Error("테스트 영상 감지 미지원");
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined || tab.url !== __EXTENSION_TEST_VIDEO_URL__) throw new Error("테스트 페이지가 아님");
  const [frame] = await browser.scripting.executeScript({ target: { tabId: tab.id }, func: readTestVideo, args: [__EXTENSION_TEST_VIDEO_URL__] });
  const [current] = await browser.tabs.query({ active: true, currentWindow: true });
  if (current?.id !== tab.id || current.url !== __EXTENSION_TEST_VIDEO_URL__ || !Number.isSafeInteger(frame?.result) || frame.result! < 0) throw new Error("테스트 위치 확인 실패");
  return frame.result!;
}
