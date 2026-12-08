import { useState } from "react";
import { outlineLectureProgress, outlineSelectionRemaining, readOutline } from "./MocaPreview";

type Entry = ReturnType<typeof readOutline>[number];
type Browser = { tabs: { query(query: { active: true; currentWindow: true }): Promise<Array<{ id?: number; url?: string }>> }; scripting: { executeScript(query: { target: { tabId: number }; func: typeof readOutline }): Promise<Array<{ result?: Entry[] }>> } };
const modulePage = "https://moca.ajou.ac.kr/member/rl/module/info/view.do";
export type SelectedLecture = { title: string; sequence: number; durationSeconds: number; startPoint: { mode: "from-start" | "resume"; positionSeconds: number } };
export function PocketOutline({ onInput, onPlan, canPlan, canInput }: { onInput: () => void; onPlan: (rows: SelectedLecture[]) => void; canPlan: boolean; canInput: boolean }) {
  const [rows, setRows] = useState<Entry[]>([]); const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const [confirmed, setConfirmed] = useState(false);
  const [startMode, setStartMode] = useState<"from-start" | "resume" | "">("");
  async function read() {
    const api = (globalThis as { chrome?: Browser }).chrome; if (!api) return;
    setBusy(true); setError(""); setRows([]); setChosen(new Set()); setConfirmed(false); setStartMode("");
    try { const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined || tab.url?.split(/[?#]/)[0] !== modulePage) throw new Error();
      const [result] = await api.scripting.executeScript({ target: { tabId: tab.id }, func: readOutline });
      const [current] = await api.tabs.query({ active: true, currentWindow: true });
      if (current?.id !== tab.id || current.url?.split(/[?#]/)[0] !== modulePage || !result?.result?.length) throw new Error();
      setRows(result.result); setChosen(new Set(result.result.map((_, index) => index)));
    } catch { setError("MOCA 모듈 상세 화면의 목차를 확인하지 못했습니다. 화면을 확인하고 다시 시도해주세요."); }
    finally { setBusy(false); }
  }
  const selected = rows.filter((_, index) => chosen.has(index));
  const selectedSeconds = selected.reduce((sum, row) => sum + row.seconds, 0);
  return <section className="screen" aria-label="MOCA 목차"><h2>MOCA 목차 미리보기</h2>
    <div className="pocket-card"><p>열람과 선택만으로는 전송하지 않습니다. 선택한 제목·순서·원래 길이와 직접 선택한 시작 기준만 목록 검토와 등록에 사용합니다. 원래 진도율과 주소는 보내지 않습니다.</p>
      <button disabled={busy} onClick={() => void read()}>현재 목차 읽기</button>{error && <p role="alert">{error}</p>}
      {!!rows.length && <><ol>{rows.map((row, index) => <li key={index}><label><input type="checkbox" checked={chosen.has(index)} onChange={() => { setConfirmed(false); setStartMode(""); setChosen(old => { const next = new Set(old); if (next.has(index)) next.delete(index); else next.add(index); return next; }); }} /> {row.title}</label> · {Math.floor(row.seconds / 60)}분 {row.seconds % 60}초<br />
        {outlineLectureProgress(row)}</li>)}</ol>
        <p aria-live="polite">선택 {selected.length}강 · 합산 {Math.floor(selectedSeconds / 60)}분 {selectedSeconds % 60}초<br />
          {outlineSelectionRemaining(selected)}
        </p>
        <button disabled={!selected.length} onClick={() => setConfirmed(true)}>선택 완료</button>
        {confirmed && <div><p>선택한 강의 수와 합산 시간을 확인했어요.</p>
          <fieldset className="pocket-start-mode"><legend>학습 시작 방식</legend>
            <div className="pocket-start-options">
              <button type="button" aria-pressed={startMode === "resume"} onClick={() => setStartMode("resume")}>남은 부분부터</button>
              <button type="button" aria-pressed={startMode === "from-start"} onClick={() => setStartMode("from-start")}>처음부터</button>
            </div>
          </fieldset>
          {startMode === "resume" && selected.some(row => row.percent === null) && <p>진도를 확인하지 못한 강의는 처음부터 배정합니다.</p>}
          <p>MOCA의 추정 위치는 계획 시작 기준이며 실제 공부 기록이나 완료가 아닙니다.</p>
          <button disabled={!canPlan || !startMode} onClick={() => onPlan(selected.map((row, index) => ({ title: row.title, sequence: index + 1, durationSeconds: row.seconds,
            startPoint: startMode === "resume" && row.percent !== null ? { mode: "resume", positionSeconds: Math.round(row.seconds * row.percent / 100) } : { mode: "from-start", positionSeconds: 0 } })))}>선택한 강의로 계획 만들기</button>
          {!canPlan && <p>학생 연결과 진행 중인 목록 처리를 확인해주세요.</p>}
          <button disabled={!canInput} onClick={onInput}>목록 직접 입력</button></div>}</>}
    </div></section>;
}
