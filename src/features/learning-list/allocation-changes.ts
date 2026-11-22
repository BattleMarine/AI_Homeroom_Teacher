type Slot = { itemKey: string; date: string; durationSeconds: number };
/** 구간 ID가 재생성되더라도 같은 강의·날짜의 총 배정량으로 비교한다. */
export function allocationChanges(existingKeys: readonly string[], before: readonly Slot[], after: readonly Slot[]) {
  const keys = new Set(existingKeys);
  const rows = new Map<string,{itemKey:string; date:string; before:number; after:number}>();
  for (const [side, slots] of [["before",before],["after",after]] as const) {
    for (const slot of slots) {
      if (!keys.has(slot.itemKey)) continue;
      const id = JSON.stringify([slot.date,slot.itemKey]);
      const row = rows.get(id) ?? {itemKey:slot.itemKey,date:slot.date,before:0,after:0};
      row[side] += slot.durationSeconds; rows.set(id,row);
    }
  }
  return [...rows.values()].filter(r=>r.before!==r.after).sort((a,b)=>a.date.localeCompare(b.date)||a.itemKey.localeCompare(b.itemKey));
}
