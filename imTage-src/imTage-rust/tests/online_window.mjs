// Exercise the actual same-origin protocol, renderer and native host together.
import {setTimeout as delay} from 'node:timers/promises';
import {writeFile} from "node:fs/promises";
import assert from 'node:assert/strict';
const [, ,port,mode]=process.argv;
let target;
for(let n=0;n<160&&!target;n++){
  try{target=(await (await fetch("http://127.0.0.1:"+port+"/json/list")).json()).find(t=>t.type==="page"&&t.url.includes("imtage.localhost"));}catch{}
  await delay(150);
}
assert(target,"test window missing");
const ws=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail});
let id=0;
const calls=new Map();
ws.onmessage=({data})=>{
  const msg=JSON.parse(data);
  if(msg.id){calls.get(msg.id)(msg.result);calls.delete(msg.id);}
  if(msg.method==="Runtime.exceptionThrown")console.error("UI exception",msg.params.exceptionDetails.exception?.description);
};
function call(method,params={}){
  return new Promise(resolve=>{calls.set(++id,resolve);ws.send(JSON.stringify({id,method,params}))});
}
async function run(expr){
 const r=await call("Runtime.evaluate",{expression:expr,awaitPromise:true,returnByValue:true});
 if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||"evaluation failed");
 return r.result.value;
}
async function until(expr,n=100){
 for(let i=0;i<n;i++){if(await run("Boolean("+expr+")"))return;await delay(130);}
 throw Error("Timeout "+expr+" "+await run("document.body.innerText.slice(0,500)"));
}
const click=sel=>run("document.querySelector("+JSON.stringify(sel)+").click()");
const key=async(key,modifiers=0)=>{for(const type of ["keyDown","keyUp"])await call("Input.dispatchKeyEvent",{type,key,modifiers,windowsVirtualKeyCode:({Escape:27,ArrowRight:39,ArrowLeft:37,Delete:46})[key]})};
try{
 await call("Runtime.enable");await call("Emulation.setFocusEmulationEnabled",{enabled:true});
 if(mode==="scroll"){
   await until("document.querySelector('#wall .tile')",200);
   const summary=await run(`(async()=>{
      const s=document.querySelector('#scroller'),wait=ms=>new Promise(r=>setTimeout(r,ms));
      const seen=new Set();
      for(let n=0;n<160&&seen.size<3500;n++){
        s.scrollTop=s.scrollHeight;
        await wait(65);
        for(const tile of document.querySelectorAll('#wall .tile'))seen.add(tile.photo.id);
      }
      const mid=s.scrollHeight*.53,frames=[];
      let last=await new Promise(requestAnimationFrame);
      for(let i=0;i<360;i++){
        const step=i%120;
        s.scrollTop=mid+(step<60?step:120-step)*60;
        const t=await new Promise(requestAnimationFrame);
        frames.push(t-last);last=t;
      }
      frames.sort((a,b)=>a-b);
      return {rows:seen.size,frames:frames.length,p50_ms:frames[179],p95_ms:frames[341],max_ms:frames.at(-1)};
   })()`);
   assert(summary.rows>1000);
   console.log("scroll",summary);
   await writeFile(process.argv[4],JSON.stringify(summary));process.exit(0);
 }
 await until("window.ImtageOnline&&document.querySelector('#wall .tile')");
 assert.equal(await run("performance.getEntriesByType('resource').filter(e=>e.name.includes('/desktop/online')).length"),0);
 console.log("cold start: no online requests");
 console.log("gallery",await run("Array.from(document.querySelectorAll('#wall .tile'),b=>[b.photo.workId,b.dataset.work,b.photo.page])"));
 await run("Array.from(document.querySelectorAll('#wall .tile')).find(b=>b.photo.site==='pixiv').click()");
 await until("document.querySelector('#viewer .av-frame')?.naturalWidth>0");
 console.log("local",await run("[document.querySelector('.av-name').textContent,document.querySelector('#viewer .av-frame').naturalWidth,document.querySelector('#viewer').open]"));
 const firstPage=await run("document.querySelector('.av-name').textContent");
 await key("ArrowRight");
 await until("document.querySelector('.av-name').textContent!=="+JSON.stringify(firstPage));
 if(firstPage.includes("7 / 12")){
   await until("Array.from(document.querySelectorAll('#viewer .av-frame')).some(img=>img.naturalWidth===207&&img.naturalHeight===122)");
 }
 console.log("step",await run("[document.querySelector('.av-name').textContent,Array.from(document.querySelectorAll('#viewer .av-frame'),i=>[i.naturalWidth,i.naturalHeight]),document.querySelector('#viewer').open]"));
 await key("Escape");await delay(450);
 if(await run("document.querySelector('#viewer').open"))await run("AlbumViewer.close()");
 await until("!document.querySelector('dialog[open]')");
 await delay(600);
 await click("#modes button:last-child");await delay(450);
 if(await run("!!document.querySelector('.album-dialog-danger')"))await click(".album-dialog-danger");
 await until("document.body.classList.contains('online-mode')");
 if(mode==="resume"){
   await click('#ol-nav [data-tab=downloads]');
   await until("document.querySelector('.ol-task')?.textContent.includes('已暂停')");
   console.log("restart kept task paused");
   await run("Array.from(document.querySelectorAll('.ol-task button')).find(x=>x.textContent==='继续').click()");
   await until("document.querySelector('.ol-task summary span')?.textContent.startsWith('完成')",600);
   console.log("manual resume finished");
   process.exit(0);
 }
 if(mode==="offline") {console.log("mode switch OK");process.exit(0);}
 await run("document.querySelector('#ol-query').value='landscape rating:g'; document.querySelector('#ol-search').requestSubmit()");
 await until("document.querySelector('#ol-wall img.is-loaded')",240);
 if(mode==="tray"){
   await until("document.querySelector('#ol-errors')?.textContent.includes('请先登录 Pixiv')");
   console.log("one source unavailable, other preview ready");
 }
 console.log("online cards",await run("document.querySelectorAll('.ol-card').length"));
 if(mode==="organize"){
   await until("Array.from(document.querySelectorAll('#ol-wall .ol-card')).some(s=>!s.locate.hidden)");
   await run("window.testCard=Array.from(document.querySelectorAll('#ol-wall .ol-card')).find(s=>!s.locate.hidden);true");
   if(await run("window.testCard.heart.classList.contains('liked')")){
     await run("window.testCard.heart.click()");
     await until("!window.testCard.heart.classList.contains('liked')");
   }
   await run("window.testCard.heart.click()");
   await until("window.testCard.heart.classList.contains('liked')");
   await run("window.testCard.heart.click()");
   await until("!window.testCard.heart.classList.contains('liked')&&!window.testCard.locate.hidden");
   console.log("local heart toggled while preserving the original");
   await run("document.querySelectorAll('#ol-wall .tile')[0].dispatchEvent(new MouseEvent('click',{detail:2,bubbles:true}))");
   await run("document.querySelectorAll('#ol-wall .tile')[2].dispatchEvent(new MouseEvent('click',{shiftKey:true,detail:1,bubbles:true}))");
   await until("document.querySelector('#ol-sub').textContent.includes('已选 3')");
   await click("#ol-batch button");
   await until("document.querySelector('.album-filter-panel p')?.textContent.includes('3 件')");
   console.log("selection",await run("document.querySelector('.album-filter-panel p').textContent"));
   await click(".album-dialog-actions button");
   await until("!document.querySelector('dialog[open]')");
   await click("#ol-batch button:last-child");
   await run("window.testCard.locate.click()");
   await until("!document.body.classList.contains('online-mode')&&document.querySelector('#viewer').open&&document.querySelector('#viewer .av-frame')?.naturalWidth>0");
   console.log("opened saved work locally");
   // The first Escape dismisses the tag panel if it is open.
   await key("Escape");await delay(420);
   if(await run("document.querySelector('#viewer').open"))await key("Escape");
   await until("!document.querySelector('dialog[open]')");
   await click("#modes button:last-child");
   await until("document.body.classList.contains('online-mode')&&document.querySelector('#ol-query').value==='landscape rating:g'");
   await run("const search=document.querySelector('#ol-query');search.focus();search.value='-长发';search.dispatchEvent(new Event('input'))");
   await until("document.querySelector('#ol-suggest button small')?.textContent==='long_hair'");
   await click("#ol-suggest button");
   assert.equal(await run("document.querySelector('#ol-query').value.trim()"),"-long_hair");
   console.log("restored search, Chinese suggestion retained exclusion");
   process.exit(0);
 }
 await click("#ol-wall .tile");
 await until("document.querySelector('#viewer .av-frame')?.naturalWidth>0",260);
 console.log("viewer",await run("document.querySelector('.av-name').textContent"));
 const del=await run("document.querySelector('#viewer .av-dock')?.textContent");
 console.log("dock",del);
 await key("Delete");await delay(150);
 assert.equal(await run("document.querySelectorAll('dialog[open]').length"),1);
 await key("Escape");await delay(450);
 if(await run("document.querySelector('#viewer').open"))await run("AlbumViewer.close()");
 await until("!document.querySelector('dialog[open]')");await delay(500);
 await click('#ol-wall button[aria-label="保存整件作品"]');
 await delay(400);
 await click('#ol-nav [data-tab=downloads]');
 if(mode==="tray"){
   await until("document.querySelector('.ol-task')?.textContent.includes('下载中')");
   await run("HostLibrary.json('/v1/admin/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({keepRunning:true})}).then(()=>true)");
   console.log("closing with tray enabled");
   // The private desktop has no Explorer taskbar. Python checks the local
   // host and the persistent queue after sending WM_CLOSE to this process.
   process.exit(0);
 }
 if(mode==="interrupt"){await delay(400);console.log("closing with",await run("document.querySelector('#ol-queue').innerText.slice(0,250)"));process.exit(0);}
 await until("document.querySelector('.ol-task summary span')?.textContent.startsWith('完成')",540);
 console.log("download complete");
 await click("#settings-button");await until("document.querySelector('#settings-online-tab')");
 await click("#settings-online-tab");await until("document.querySelector('#ol-sites input')");
 console.log("settings OK");
 await click(".settings-back");await delay(500);await click("#modes button");
 await until("!document.body.classList.contains('online-mode')");
 console.log("return local OK");
}finally{ws.close();}
