// No automation dependency: Firefox BiDi and Chromium CDP over Node's WebSocket.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export async function until(check, timeout=10000) {
  const end=Date.now()+timeout;
  do { if(await check()) return; await delay(50); } while(Date.now()<end);
  throw new Error('Browser condition timed out');
}
export async function browser(kind) {
  const profile=await mkdtemp(join(tmpdir(),'lf-ui-'));
  const firefox=kind.startsWith('firefox');
  if(firefox) await writeFile(join(profile,'user.js'), Object.entries({
    'ui.systemUsesDarkTheme':kind==='firefox-dark'?1:0,
    'network.proxy.type':1,'network.proxy.http':'127.0.0.1','network.proxy.http_port':1,
    'network.proxy.ssl':'127.0.0.1','network.proxy.ssl_port':1,'network.proxy.no_proxies_on':'127.0.0.1',
    'network.trr.mode':5,'network.dns.disablePrefetch':true,'network.prefetch-next':false,
    'network.connectivity-service.enabled':false,'network.captive-portal-service.enabled':false,
    'browser.safebrowsing.malware.enabled':false,'browser.safebrowsing.phishing.enabled':false,
    'datareporting.policy.dataSubmissionEnabled':false,'toolkit.telemetry.enabled':false,
    'app.update.disabledForTesting':true,'extensions.update.enabled':false,
  }).map(([k,v])=>`user_pref(${JSON.stringify(k)},${JSON.stringify(v)});`).join('\n'));
  const args=firefox?['--headless','--no-remote','--profile',profile,'--remote-debugging-port=0','about:blank']:
    ['--headless','--no-sandbox',`--user-data-dir=${profile}`,'--remote-debugging-port=0','--disable-background-networking',
      '--disable-component-update','--disable-sync','--no-first-run','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1','about:blank'];
  const child=spawn(firefox?'firefox':kind,args,{stdio:['ignore','pipe','pipe']});
  let endpoint='',logs='',ws;
  for(const stream of [child.stdout,child.stderr]) stream.on('data',data=>{
    logs+=String(data); endpoint ||= /(?:WebDriver BiDi|DevTools) listening on (ws:\/\/\S+)/.exec(logs)?.[1]??'';
  });
  const close=async()=>{
    ws?.close();
    if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}
    await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  };
  try {
    await until(()=>endpoint||child.exitCode!==null,30000);
    if(!endpoint)throw new Error(`Browser failed: ${logs.slice(-1500)}`);
    ws=new WebSocket(endpoint+(firefox?'/session':'')); await once(ws,'open');
    let id=0,sessionId;
    async function call(method,params={},session=sessionId){
      const key=++id;
      return new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>{ws.removeEventListener('message',reply);reject(new Error(`Timeout: ${method}`));},15000);
        const reply=({data})=>{const msg=JSON.parse(data);if(msg.id!==key)return;clearTimeout(timeout);ws.removeEventListener('message',reply);
          if(msg.error)reject(new Error(`${method}: ${JSON.stringify(msg.error)} ${msg.message??''}`));else resolve(msg.result);};
        ws.addEventListener('message',reply);ws.send(JSON.stringify({id:key,method,params,...(!firefox&&session?{sessionId:session}:{})}));
      });
    }
    let context;
    if(firefox){await call('session.new',{capabilities:{alwaysMatch:{}}});context=(await call('browsingContext.create',{type:'tab'})).context;}
    else {const {targetId}=await call('Target.createTarget',{url:'about:blank'});sessionId=(await call('Target.attachToTarget',{targetId,flatten:true})).sessionId;await call('Page.enable');}
    async function evaluate(expression){
      if(firefox){const r=await call('script.evaluate',{expression:`(async()=>JSON.stringify(await (${expression})))()`,target:{context},awaitPromise:true});
        if(r.type!=='success')throw new Error(JSON.stringify(r.exceptionDetails));return r.result.value===undefined?undefined:JSON.parse(r.result.value);}
      const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
      if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails));return r.result.value;
    }
    return {close,call,evaluate,
      async navigate(url){if(firefox)await call('browsingContext.navigate',{context,url,wait:'complete'});else{await call('Page.navigate',{url});await until(()=>evaluate('document.readyState==="complete"'));}},
      async click(selector){await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw new Error('Missing control');el.scrollIntoView({block:'center'});el.focus();el.click();return true})()`);},
      async viewport(width,height){if(firefox)await call('browsingContext.setViewport',{context,viewport:{width,height},devicePixelRatio:1});else await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});},
      async scheme(scheme){if(firefox){if(await evaluate(`matchMedia('(prefers-color-scheme: ${scheme})').matches`)!==true)throw new Error('Unexpected Firefox color scheme');}else await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});},
      async screenshot(path){const r=firefox?await call('browsingContext.captureScreenshot',{context,origin:'viewport'}):await call('Page.captureScreenshot',{format:'png'});await writeFile(path,Buffer.from(r.data,'base64'));},
    };
  } catch(error){await close();throw error;}
}
