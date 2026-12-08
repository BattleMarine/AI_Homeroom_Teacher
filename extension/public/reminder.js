// 프로필당 다음 알림 하나. 학습 정보·토큰·사이트 주소를 보관하지 않는다.
const reminderKey = "study-reminder";
let operations = Promise.resolve();
function serial(action) {
  const result = operations.then(action);
  operations = result.catch(() => {});
  return result;
}
const stored = async () => (await chrome.storage.local.get(reminderKey))[reminderKey] ?? null;
async function clearReminder() {
  await chrome.storage.local.remove(reminderKey);
  await chrome.alarms.clear(reminderKey);
}
async function restore() {
  const when = await stored();
  if (!when) return;
  if (!await chrome.permissions.contains({permissions:["notifications"]})) return clearReminder();
  if (!await chrome.alarms.get(reminderKey)) await chrome.alarms.create(reminderKey,{when:Math.max(Date.now()+1000,when)});
}
chrome.runtime.onStartup.addListener(()=>void serial(restore));
chrome.runtime.onInstalled.addListener(()=>void serial(restore));
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.id!==chrome.runtime.id || !(sender.url?.startsWith(chrome.runtime.getURL("index.html")) || sender.url?.startsWith(chrome.runtime.getURL("pocket.html"))) || msg?.type!=="study-reminder")return;
  serial(async()=>{
    if(msg.action==="clear") await clearReminder();
    else if(msg.action==="set"){
      if(!Number.isSafeInteger(msg.when)||msg.when<=Date.now()||msg.when>Date.now()+86400000+60000)throw Error();
      if(!await chrome.permissions.contains({permissions:["notifications"]}) || await chrome.notifications.getPermissionLevel()!=="granted")throw Error();
      await chrome.alarms.create(reminderKey,{when:msg.when});
      try{await chrome.storage.local.set({[reminderKey]:msg.when});}catch(error){await clearReminder();throw error;}
    } else if(msg.action!=="get") throw Error();
    return {ok:true,when:await stored()};
  }).then(reply,()=>reply({ok:false}));return true;
});
chrome.alarms.onAlarm.addListener(alarm=>{
  if(alarm.name!==reminderKey)return;
  void serial(async()=>{
    const when=await stored();
    if(!when || when>Date.now()+1000)return;
    await clearReminder();
    if(!await chrome.permissions.contains({permissions:["notifications"]}))return;
    const canvas=new OffscreenCanvas(64,64), g=canvas.getContext("2d");
    g.fillStyle="#255c3d";g.fillRect(0,0,64,64);g.fillStyle="white";g.font="bold 32px sans-serif";g.fillText("AI",13,44);
    const blob=await canvas.convertToBlob({type:"image/png"});
    const iconUrl="data:image/png;base64,"+btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())));
    await chrome.notifications.create(reminderKey,{type:"basic",title:"AI 담임 · 공부할 시간이에요",message:"오늘 보드를 열고 이어 들을 강의를 확인하세요.",iconUrl});
  });
});
function openBoard(id){
  if(id===reminderKey)void chrome.tabs.create({url:chrome.runtime.getURL("index.html#today")});
}
function listenClicks(){const event=chrome.notifications?.onClicked;if(event&&!event.hasListener(openBoard))event.addListener(openBoard);}
listenClicks();
chrome.permissions.onAdded.addListener(listenClicks);
chrome.permissions.onRemoved.addListener(p=>{if(p.permissions?.includes("notifications"))void serial(clearReminder);});
