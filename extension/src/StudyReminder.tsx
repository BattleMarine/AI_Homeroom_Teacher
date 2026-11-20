import { useEffect, useState } from "react";

type Reply={ok:boolean;when:number|null};
type Api={permissions:{request(p:{permissions:string[]}):Promise<boolean>};runtime:{sendMessage(msg:unknown):Promise<Reply>}};
const chromeApi=()=> (globalThis as typeof globalThis & {chrome?:Api}).chrome;
const ask=(action:string,when?:number)=>chromeApi()?.runtime?.sendMessage({type:"study-reminder",action,when});
const display=(n:number)=>new Date(n).toLocaleString("ko-KR",{month:"numeric",day:"numeric",hour:"numeric",minute:"2-digit"});
export function StudyReminder({minutes}:{minutes?:number}){
  const [time,setTime]=useState(""),[when,setWhen]=useState<number|null>(null),[note,setNote]=useState(""),[busy,setBusy]=useState(false);
  useEffect(()=>{let active=true;
    const read=()=>{void ask("get")?.then(r=>{if(active&&r?.ok)setWhen(r.when);}).catch(()=>{});};
    read();window.addEventListener("study-reminder-change",read);window.addEventListener("focus",read);
    return ()=>{active=false;window.removeEventListener("study-reminder-change",read);window.removeEventListener("focus",read);};
  },[]);
  useEffect(()=>{if(when===null)return;const timer=setTimeout(()=>setWhen(null),Math.max(0,when-Date.now()));return ()=>clearTimeout(timer);},[when]);
  async function save(clear=false){
    setBusy(true);setNote("");
    try{
      let next:number|undefined;
      if(!clear){
        if(minutes)next=Date.now()+minutes*60000;
        else{if(!time)return;const d=new Date(),[h,m]=time.split(":").map(Number);d.setHours(h,m,0,0);if(d.getTime()<=Date.now())d.setDate(d.getDate()+1);next=d.getTime();}
        if(!await chromeApi()?.permissions?.request({permissions:["notifications"]})){setNote("알림을 허용하지 않았습니다. 오늘 보드는 그대로 사용할 수 있습니다.");return;}
      }
      const r=await ask(clear?"clear":"set",next);
      if(!r?.ok)throw Error();
      setWhen(r.when);setNote(clear?"알림을 껐습니다.":"알림을 예약했습니다.");window.dispatchEvent(new Event("study-reminder-change"));
    }catch{setNote("알림을 설정하지 못했습니다. 브라우저 알림 권한을 확인하세요. 계획은 바뀌지 않습니다.");}finally{setBusy(false);}
  }
  return <section aria-label={minutes?"담임 알림 제안":"공부 시작 알림"}><h3>{minutes?"담임 알림 제안":"공부 시작 알림"}</h3>
    <p>이 브라우저 프로필에 다음 알림 한 번만 예약합니다. 새 예약은 기존 알림을 바꾸며 학습 계획은 바뀌지 않습니다.</p>
    {minutes?null:<label>다음 알림 시각 <input type="time" value={time} onChange={e=>setTime(e.target.value)}/></label>}
    <button disabled={busy||(!minutes&&!time)} onClick={()=>void save()}>{minutes?minutes+"분 뒤 알림 예약":"선택한 시각에 알림 예약"}</button>
    {when && <p>예약: {display(when)} <button disabled={busy} onClick={()=>void save(true)}>알림 끄기</button></p>}
    <p role="status">{note}</p></section>;
}
