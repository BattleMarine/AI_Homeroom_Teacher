import { useEffect, useId, useRef, useState } from "react";
import type { UserSource } from "./types";

export function SourceHideControls({ source, disabled, onHide }: { source: UserSource; disabled: boolean; onHide: () => void }) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const prompt = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) cancel.current?.focus(); }, [open]);
  function close() { setOpen(false); prompt.current?.focus(); }

  return <>
    <button ref={prompt} disabled={disabled} aria-expanded={open} onClick={() => setOpen(value => !value)}>내 목록에서만 숨기기</button>
    {open && <div role="group" aria-labelledby={titleId} onKeyDown={event => {
      if (event.key === "Escape" && !disabled) { event.preventDefault(); close(); }
    }}>
      <p id={titleId}>{source.title} · {Array.isArray(source.items) ? `${source.items.length}강` : "강의 수 미확인"}</p>
      <p>내 목록에서 숨길까요? 현재 계획과 수강 기록은 그대로 유지됩니다.</p>
      <button ref={cancel} disabled={disabled} onClick={close}>숨기기 취소</button>{" "}
      <button disabled={disabled} onClick={onHide}>숨기기 확인</button>
    </div>}
  </>;
}
