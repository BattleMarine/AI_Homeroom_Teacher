import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {readFile} from "node:fs/promises";

test("프로필 로컬 예약의 교체·복구·취소·발화 및 권한 거절",async()=>{
  const event=()=>{const listeners=new Set();return {addListener:f=>listeners.add(f),hasListener:f=>listeners.has(f),fire:(...args)=>{for(const f of listeners)f(...args);}}};
  const name="study-reminder", local={}, notices=[],tabs=[];
  let alarm,granted=true,os=true,now=100000;
  const chrome={runtime:{id:"fixture",getURL:s=>"chrome-extension://fixture/"+s,onStartup:event(),onInstalled:event(),onMessage:event()},
    permissions:{contains:async()=>granted,onAdded:event(),onRemoved:event()},
    storage:{local:{get:async()=>({...local}),set:async x=>Object.assign(local,x),remove:async k=>delete local[k]}},
    alarms:{get:async()=>alarm,create:async(n,{when})=>{alarm={name:n,scheduledTime:when}},clear:async()=>{alarm=undefined},onAlarm:event()},
    notifications:{getPermissionLevel:async()=>os?"granted":"denied",create:async(...x)=>notices.push(x),onClicked:event()},
    tabs:{create:async x=>tabs.push(x)}};
  const context=vm.createContext({chrome,Date:{now:()=>now},btoa,OffscreenCanvas:class{getContext(){return {fillRect(){},fillText(){}}}async convertToBlob(){return new Blob(["fixture"])}}});
  vm.runInContext(await readFile(new URL("./public/reminder.js",import.meta.url),"utf8"),context);
  const send=(action,when)=>new Promise(resolve=>chrome.runtime.onMessage.fire({type:name,action,when},{id:"fixture",url:chrome.runtime.getURL("index.html")},resolve));
  const next=now+1800000;
  granted=false;assert.equal((await send("set",next)).ok,false);assert.equal(alarm,undefined);
  granted=true;os=false;assert.equal((await send("set",next)).ok,false);os=true;
  assert.equal((await send("set",next)).when,next);assert.equal(alarm.scheduledTime,next);
  assert.equal((await send("set",next+60000)).when,next+60000);
  alarm=undefined;chrome.runtime.onStartup.fire();await send("get");assert.equal(alarm.scheduledTime,next+60000);
  assert.equal((await send("clear")).when,null);chrome.alarms.onAlarm.fire({name});await send("get");assert.equal(notices.length,0);
  await send("set",next);now=next;chrome.alarms.onAlarm.fire({name});chrome.alarms.onAlarm.fire({name});
  await send("get");assert.equal(notices.length,1);assert.equal(local[name],undefined);
  chrome.notifications.onClicked.fire(name);assert.equal(tabs[0].url,chrome.runtime.getURL("index.html#today"));
  await send("set",now+60000);granted=false;chrome.permissions.onRemoved.fire({permissions:["notifications"]});await send("get");
  assert.equal(alarm,undefined);assert.equal(local[name],undefined);
});
