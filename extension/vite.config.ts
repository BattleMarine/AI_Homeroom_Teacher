import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const origin = process.env.EXTENSION_API_ORIGIN ?? "";
const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
const testVideoUrl = process.env.EXTENSION_TEST_VIDEO_URL ?? "";
const testVideoMatch = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/fixture-video\.html$/.exec(testVideoUrl);
const comparisonEnabled = process.env.EXTENSION_UI_COMPARISON === "1";
const mocaMatch = "https://moca.ajou.ac.kr/*";
if (testVideoUrl && (!testVideoMatch || Number(testVideoMatch[1]) > 65535)) throw new Error("테스트 영상 주소는 루프백 fixture-video.html만 허용합니다.");
if (!match || Number(match[1]) > 65535) {
  throw new Error("EXTENSION_API_ORIGIN에 포트가 포함된 로컬 루프백 HTTP origin만 지정해주세요.");
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), {
    name: "extension-manifest",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "manifest.json", source: JSON.stringify({
        manifest_version: 3,
        minimum_chrome_version: "116",
        name: "AI 담임 - 학습 링크",
        version: "0.1.0",
        description: "MOCA에서 오늘의 학습을 확인하고 담임과 대화하는 로컬 개발용 확장",
        permissions: ["sidePanel", "activeTab", "scripting", "alarms", "storage"],
        optional_permissions: ["notifications"],
        host_permissions: ["http://127.0.0.1/*", mocaMatch],
        content_scripts: [{ matches: [mocaMatch], js: ["pocket-launcher.js"], all_frames: false }],
        content_security_policy: { extension_pages: `script-src 'self'; object-src 'self'; connect-src 'self' ${origin};` },
        action: { default_title: "AI 담임 열기" },
        background: { service_worker: "background.js" },
        side_panel: { default_path: "index.html" },
        web_accessible_resources: [{ resources: ["pocket.html"], matches: [mocaMatch] }],
      }, null, 2) });
    },
  }],
  define: { __EXTENSION_API_ORIGIN__: JSON.stringify(origin), __EXTENSION_TEST_VIDEO_URL__: JSON.stringify(testVideoUrl), __EXTENSION_UI_COMPARISON__: JSON.stringify(comparisonEnabled) },
  build: { outDir: "dist", rollupOptions: { input: {
    main: fileURLToPath(new URL("./index.html", import.meta.url)), pocket: fileURLToPath(new URL("./pocket.html", import.meta.url)),
    ...(comparisonEnabled ? { comparison: fileURLToPath(new URL("./comparison.html", import.meta.url)) } : {}),
  } } },
});
