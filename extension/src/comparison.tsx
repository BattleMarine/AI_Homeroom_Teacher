import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { StudyWorkspace } from "./main";
import "./comparison.css";

declare const __EXTENSION_UI_COMPARISON__: boolean;
type Mode = "sidebar" | "floating";
function Comparison() {
  const [started, setStarted] = useState(false); const [mode, setMode] = useState<Mode>("sidebar"); const [minimized, setMinimized] = useState(false);
  const video = useRef<HTMLVideoElement>(null); const reopen = useRef<HTMLButtonElement>(null); const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!started || !video.current) return;
    const canvas = document.createElement("canvas"); canvas.width = 640; canvas.height = 360;
    const context = canvas.getContext("2d"); if (!context) return;
    let frame = 0; const draw = () => { context.fillStyle = "#263d5a"; context.fillRect(0, 0, 640, 360);
      context.fillStyle = "#fff"; context.font = "28px sans-serif"; context.fillText("비교용 합성 학습 영상", 120, 160); context.fillText(String(frame++), 300, 210); };
    draw(); const timer = window.setInterval(draw, 100); const stream = canvas.captureStream(10); const target = video.current;
    target.srcObject = stream; void target.play().catch(() => {});
    return () => { window.clearInterval(timer); stream.getTracks().forEach(track => track.stop()); target.srcObject = null; };
  }, [started]);
  function collapse() { setMinimized(true); window.setTimeout(() => reopen.current?.focus(), 0); }
  function open() { setMinimized(false); window.setTimeout(() => close.current?.focus(), 0); }
  if (!__EXTENSION_UI_COMPARISON__ || location.protocol !== "chrome-extension:") return <main><p>비교 실험은 전용 확장 내부에서만 사용할 수 있습니다.</p></main>;
  return <main className="compare-page"><h1>담임 화면 비교 실험</h1>
    <p>확장 내부의 합성 영상과 동일한 담임 화면을 비교합니다. 두 방식 모두 모사이며 실제 브라우저 사이드패널 측정이 아닙니다. 실제 사이트에는 삽입하지 않습니다.</p>
    {!started ? <button onClick={() => setStarted(true)}>비교 실험 시작</button> : <>
      <nav aria-label="비교 방식"><button aria-pressed={mode === "sidebar"} onClick={() => setMode("sidebar")}>사이드패널 모사</button>
        <button aria-pressed={mode === "floating"} onClick={() => setMode("floating")}>접이식 담임 모사</button></nav>
      <div className={"compare-stage " + mode} aria-label="비교 영상 화면">
        <div className="compare-video"><video ref={video} controls muted playsInline aria-label="실험 영상" /><p>합성 영상은 외부 사이트와 무관하며 소리가 없습니다.</p></div>
        <aside className={"compare-assistant " + (minimized ? "minimized" : "")} aria-label="담임 모사 화면">
          {minimized ? <button ref={reopen} onClick={open}>담임 다시 열기</button> : <header><strong>{mode === "sidebar" ? "사이드패널 모사" : "접이식 담임 모사"}</strong> <button ref={close} onClick={collapse}>담임 최소화</button></header>}
          <div className="compare-workspace" hidden={minimized}><StudyWorkspace /></div>
        </aside>
      </div>
    </>}
  </main>;
}
createRoot(document.getElementById("comparison-root")!).render(<Comparison />);
