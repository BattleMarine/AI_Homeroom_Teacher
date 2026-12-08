import { useState } from "react";

type Entry = { title: string; seconds: number; percent: number | null };
function minutes(seconds: number) {
  if (!seconds) return "0분";
  if (seconds < 150) return "5분 미만";
  return `약 ${5 * Math.round(seconds / 300)}분`;
}

function remainingSeconds({ seconds, percent }: Entry) {
  return percent === null ? null : seconds * (100 - percent) / 100;
}

export function outlineLectureProgress(entry: Entry) {
  const remaining = remainingSeconds(entry);
  return remaining === null
    ? "MOCA 진도 미확인"
    : `MOCA 진도 ${entry.percent}% · 예상 잔여 ${minutes(remaining)}`;
}

export function outlineSelectionRemaining(selected: Entry[]) {
  let unknown = 0;
  let remaining = 0;
  for (const entry of selected) {
    const seconds = remainingSeconds(entry);
    if (seconds === null) unknown++;
    else remaining += seconds;
  }
  if (!unknown) return `예상 잔여 ${minutes(remaining)}`;
  if (unknown === selected.length) return `예상 잔여 미확인 ${unknown}강`;
  return `예상 잔여 미확인 ${unknown}강 · 확인된 강의 잔여 ${minutes(remaining)}`;
}

const page = "https://moca.ajou.ac.kr/member/rl/module/info/view.do";
// Chrome은 함수를 직렬화해 탭에서 실행한다. 외부 변수나 서버 API를 참조하지 않는다.
export function readOutline(): Entry[] {
  if (location.origin !== "https://moca.ajou.ac.kr" || location.pathname !== "/member/rl/module/info/view.do") return [];
  const headings = [...document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,[role=heading]")].filter(h => h.getClientRects().length);
  const label = headings.find(h => /^목차\s*\d+$/.test(h.innerText.trim()));
  if (!label) return [];
  const count = Number(label.innerText.match(/\d+$/)?.[0]);
  if (!count || count > 500) return [];
  const result: Entry[] = [];
  for (const heading of headings.slice(headings.indexOf(label) + 1)) {
    if (!heading.querySelector("a") || !heading.innerText.trim()) return [];
    let row = heading.parentElement;
    let time: RegExpMatchArray | null = null;
    while (row && row !== document.body && row.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]").length === 1) {
      time = row.innerText.match(/(?:^|\s)(\d{1,4})\s*분\s*([0-5]?\d)\s*초(?:\s|$)/);
      if (time) break;
      row = row.parentElement;
    }
    if (!time) return [];
    let percent = null;
    while (row && row !== document.body && row.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]").length === 1) {
      const progress = /진도율\s*[:：]?\s*(100|[1-9]?\d)\s*%/.exec(row.innerText);
      if (progress) { percent = Number(progress[1]); break; }
      row = row.parentElement;
    }
    result.push({ title: heading.innerText.trim(), seconds: Number(time[1]) * 60 + Number(time[2]), percent });
    if (result.length === count) return result;
  }
  return [];
}
type BrowserApi = {
  tabs: { query(q: {active: true; currentWindow: true}): Promise<{id?: number; url?: string}[]>;
    onActivated?: ChromeEvent<() => void>; onUpdated?: ChromeEvent<(id:number, change:{status?:string;url?:string}) => void> };
  runtime?: {onMessage?: ChromeEvent<(message:unknown)=>void>};
  scripting: { executeScript(q: {target: {tabId: number}; func: typeof readOutline}): Promise<{result?: Entry[]}[]> };
};
type ChromeEvent<T> = {addListener(fn:T):void;removeListener(fn:T):void};
const browser = (globalThis as typeof globalThis & {chrome?: BrowserApi}).chrome;
async function currentModule() {
  const [tab] = await browser!.tabs.query({active: true, currentWindow: true});
  return tab?.url?.split(/[?#]/)[0] === page ? tab.id : undefined;
}
export function watchModule(onChange:(tabId:number|null)=>void) {
  let revision=0;
  const refresh=()=>{const version=++revision;void currentModule().catch(()=>undefined).then(id=>{
    if(version===revision)onChange(id??null);
  });};
  const updated=(_id:number,change:{status?:string;url?:string})=>{if(change.url || change.status==="complete")refresh();};
  const opened=(message:unknown)=>{if(message==="panel-opened")refresh();};
  browser?.tabs?.onActivated?.addListener(refresh);
  browser?.tabs?.onUpdated?.addListener(updated);
  browser?.runtime?.onMessage?.addListener(opened);
  refresh();
  return ()=>{revision++;browser?.tabs?.onActivated?.removeListener(refresh);browser?.tabs?.onUpdated?.removeListener(updated);browser?.runtime?.onMessage?.removeListener(opened);};
}
export function MocaPreview() {
  const [rows, setRows] = useState<Entry[]>([]);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const selected = rows.filter((_, i) => !excluded.has(i));
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function read() {
    setRows([]); setExcluded(new Set()); setBusy(true); setMessage("");
    try {
      const tabId = await currentModule();
      if (tabId === undefined) throw new Error();
      const [frame] = await browser!.scripting.executeScript({target: {tabId}, func: readOutline});
      if ((await currentModule()) !== tabId) throw new Error();
      if (!frame?.result?.length) { setMessage("목차의 강수·제목·시간을 모두 확인하지 못했습니다."); return; }
      setRows(frame.result);
    } catch { setMessage("MOCA 모듈 상세 탭에서 확장 아이콘을 누른 뒤 다시 시도하세요."); }
    finally { setBusy(false); }
  }
  return <section aria-label="MOCA 목차"><h2>MOCA 목차 미리보기</h2>
    <p>목차와 MOCA 진도율은 이 패널에만 표시합니다. 선택을 바꿔도 수강 기록은 변하지 않습니다.</p>
    <button disabled={busy} onClick={() => void read()}>현재 목차 읽기</button>
    <p role="status">{message || (rows.length ? `읽은 목차 ${rows.length}강` : "")}</p>
    {!!rows.length && <>
      <p aria-live="polite">선택 {selected.length}강 · 전체 길이 {minutes(selected.reduce((s,r) => s + r.seconds, 0))}<br />
        {outlineSelectionRemaining(selected)}
      </p>
      <ol>{rows.map((r,i) => <li key={i}><label><input type="checkbox" checked={!excluded.has(i)} onChange={() => setExcluded(prev => {
        const next = new Set(prev); if (next.has(i)) next.delete(i); else next.add(i); return next;
      })} /> {r.title}</label> · {Math.floor(r.seconds/60)}분 {String(r.seconds%60).padStart(2,"0")}초<br />
        {outlineLectureProgress(r)}</li>)}</ol>
      <button onClick={() => { setRows([]); setExcluded(new Set()); setMessage("미리보기를 취소했습니다."); }}>취소</button>
    </>}
  </section>;
}
