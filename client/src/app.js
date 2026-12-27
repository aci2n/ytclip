(() => {
  let timer, panel, generation = 0;
  const api = (base, path, method = 'GET', data, key) => new Promise((resolve, reject) => {
    GM_xmlhttpRequest({url: base + path, method, headers: {'Content-Type':'application/json', ...(key ? {Authorization: `Bearer ${key}`} : {})},
      data: data ? JSON.stringify(data) : undefined, timeout: 15000,
      onload: r => { try {const body = JSON.parse(r.responseText); if (r.status >= 400) throw Error(body.error || `HTTP ${r.status}`); resolve(body);} catch(e) {reject(e);}},
      onerror: () => reject(Error('Network error')), ontimeout: () => reject(Error('Request timed out'))});
  });
  function open() {
    generation++; const current = generation; clearTimeout(timer); panel?.remove();
    panel = document.createElement('dialog');
    panel.innerHTML = '<form><p>YouTube clipper</p><label>Server <input name="server" type="url" required></label><p><label>API key <input name="key" type="password" autocomplete="off" required></label></p><p><label>Start <input name="start" required></label> <label>End <input name="end" required></label></p><select name="mode"><option value="video">Video + audio</option><option value="audio">Audio</option></select> <label><input type="checkbox" name="precise">Precise cut (slower)</label><p><button>Clip</button> <button type="button" id="close">Close</button></p><p role="status"></p><button type="button" id="download" hidden>Download</button></form>';
    document.body.append(panel); panel.showModal();
    const form=panel.querySelector('form'), status=panel.querySelector('[role=status]'), download=panel.querySelector('#download');
    form.elements.server.value=GM_getValue('server','http://127.0.0.1:8080');
    form.elements.key.value=GM_getValue('key','');
    form.elements.start.value=String(Math.floor(document.querySelector('video')?.currentTime || 0));
    const stop=()=>{generation++;clearTimeout(timer);panel.remove();};
    panel.querySelector('#close').onclick=stop;panel.oncancel=stop;
    async function poll(base,id,delay=1000) {
      if(current!==generation)return;
      try {
        const job=await api(base,`/api/jobs/${id}`);
        if(current!==generation)return;
        status.textContent=job.error || `${job.phase}${job.progress == null ? '' : ` ${job.progress.toFixed(1)}%`}`;
        if(job.state==='completed') {
          download.hidden=false; download.onclick=()=>GM_download({url:base+job.download_url,name:`${id}.${GM_getValue('lastMode','video')==='audio'?'opus':'webm'}`,onerror:()=>{status.textContent='Download failed; check Tampermonkey download permissions';}});return;
        }
        if(job.state==='failed')return;
        timer=setTimeout(()=>poll(base,id),1000);
      } catch(e) {if(current!==generation)return;status.textContent=e.message;timer=setTimeout(()=>poll(base,id,Math.min(delay*2,15000)),delay);}
    }
    form.onsubmit=async e=>{
      e.preventDefault();clearTimeout(timer);download.hidden=true;
      form.querySelector('button').disabled=true;
      try {
        const base=form.elements.server.value.replace(/\/$/,'');
        const body=ClipCore.request(location.href,form.elements.start.value,form.elements.end.value,form.elements.mode.value,form.elements.precise.checked);
        GM_setValue('server',base);GM_setValue('key',form.elements.key.value.trim());status.textContent='Submitting';
        const job=await api(base,'/api/jobs','POST',body,form.elements.key.value.trim());
        GM_setValue('lastJob',{base,id:job.id});GM_setValue('lastMode',body.mode);poll(base,job.id);
      } catch(e){status.textContent=e.message;} finally {form.querySelector('button').disabled=false;}
    };
    const last=GM_getValue('lastJob',null);if(last)poll(last.base,last.id);
  }
  GM_registerMenuCommand('Clip this video',open);
  document.addEventListener('yt-navigate-start',()=>{generation++;clearTimeout(timer);panel?.remove();});
})();
