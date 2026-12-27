import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=['core.js','app.js'].map(p=>readFileSync(new URL(`../src/${p}`,import.meta.url),'utf8')).join('\n');
function setup(saved={}) {
  const storage=new Map(Object.entries(saved)), requests=[], timers=new Map(), listeners={}; let menu, next=0, removed=0;
  const elements=Object.fromEntries(['server','key','start','end','mode','precise'].map(name=>[name,{value:'',checked:false}]));elements.mode.value='video';
  const submit={disabled:false}, status={textContent:''}, download={hidden:true};
  const form={elements,querySelector:()=>submit};
  const dialog={querySelector:s=>({'form':form,'[role=status]':status,'#download':download,'#close':{}}[s]),showModal(){},remove(){removed++;}};
  const context={document:{createElement:()=>dialog,body:{append(){}},querySelector:()=>({currentTime:42.8}),addEventListener:(name,fn)=>listeners[name]=fn},location:{href:'https://www.youtube.com/watch?v=abcdefghijk'},GM_registerMenuCommand:(_,fn)=>menu=fn,GM_getValue:(k,d)=>storage.has(k)?storage.get(k):d,GM_setValue:(k,v)=>storage.set(k,v),GM_xmlhttpRequest:r=>{requests.push(r); const data=r.method==='POST'?{id:'job'}:{state:'completed',phase:'completed',progress:100,download_url:'/api/jobs/job/clip'}; r.onload({status:200,responseText:JSON.stringify(data)});},GM_download:r=>requests.push(r),setTimeout:fn=>{timers.set(++next,fn);return next;},clearTimeout:id=>timers.delete(id)};
  vm.runInNewContext(source,context);
  return {open:()=>menu(),form,status,download,requests,storage,listeners,timers,get removed(){return removed;}};
}
test('menu initializes playback and submits key only on creation',async()=>{
  const s=setup();s.open();assert.equal(s.form.elements.start.value,'42');
  s.form.elements.end.value='50';s.form.elements.key.value='secret';
  await s.form.onsubmit({preventDefault(){}});await Promise.resolve();
  assert.equal(s.requests[0].headers.Authorization,'Bearer secret');
  assert.equal(JSON.parse(s.requests[0].data).start_ms,42000);
  assert.equal(s.requests[1].headers.Authorization,undefined);
  assert.equal(s.download.hidden,false);s.download.onclick();assert.equal(s.requests[2].url,'http://127.0.0.1:8080/api/jobs/job/clip');assert.equal(s.requests[2].headers,undefined);
  assert.equal(s.form.querySelector('button').disabled,false);
});
test('invalid range sends no request',async()=>{const s=setup();s.open();s.form.elements.end.value='1';await s.form.onsubmit({preventDefault(){}});assert.equal(s.requests.length,0);assert.match(s.status.textContent,/End/);});
test('restores public status without submitting or using a key',async()=>{const s=setup({lastJob:{base:'https://clips.example',id:'old'},key:'secret'});s.open();await Promise.resolve();assert.equal(s.requests[0].method,'GET');assert.equal(s.requests[0].headers.Authorization,undefined);});
test('navigation removes active UI',()=>{const s=setup();s.open();s.listeners['yt-navigate-start']();assert.equal(s.removed,1);assert.equal(s.timers.size,0);});
