import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MailSettings } from './store.ts';
import { StepFailure } from '../pipeline/runner.ts';
const bridge=fileURLToPath(new URL('../../../../bridges/imap/bridge.py',import.meta.url));
export interface ImapDeps {
  /** Test-only injection. These values never come from an HTTP request. */
  python?:string;allowPrivateHosts?:boolean;caFile?:string;stateRoot?:string;timeoutMs?:number;
  onSpawn?:(argv:readonly string[],env:NodeJS.ProcessEnv)=>void;
}
export async function pythonAvailable(deps:ImapDeps={}):Promise<boolean> {
  try {await promisify(execFile)(deps.python??'python3',['--version'],{timeout:2000});return true;} catch{return false;}
}
export interface MailResult {accepted?:number;duplicates?:number;messages?:number}
export async function runMailbox(settings:MailSettings,password:string,options:{test:boolean;workspace:string;source:string;coreUrl:string;token?:string;signal?:AbortSignal},deps:ImapDeps={}):Promise<MailResult> {
  const temporary=await mkdtemp(join(tmpdir(),'lf-imap-'));
  try {
    const passwordFile=join(temporary,'password'),tokenFile=join(temporary,'token');
    await writeFile(passwordFile,password,{mode:0o600});
    if(options.token)await writeFile(tokenFile,options.token,{mode:0o600});
    const stateRoot=deps.stateRoot??resolve('var/imap');
    if(!options.test)await mkdir(stateRoot,{recursive:true,mode:0o700});
    const env:NodeJS.ProcessEnv={PATH:process.env.PATH,PYTHONDONTWRITEBYTECODE:'1',
      IMAP_HOST:settings.host,IMAP_PORT:String(settings.port),IMAP_USER:settings.user,IMAP_FOLDER:settings.folder,
      IMAP_MARK_SEEN:String(settings.markSeen),IMAP_PASSWORD_FILE:passwordFile,
      IMAP_CORE_URL:options.coreUrl,IMAP_STATE_FILE:join(stateRoot,`${options.workspace}.json`),IMAP_STATE_ID:options.source,
      IMAP_TIMEOUT_SECONDS:String(Math.ceil((deps.timeoutMs??120_000)/1000)),
      ...(options.token?{IMAP_CORE_TOKEN_FILE:tokenFile}:{}),
      ...(deps.allowPrivateHosts?{IMAP_ALLOW_PRIVATE_HOSTS:'1'}:{}),...(deps.caFile?{IMAP_CA_FILE:deps.caFile}:{})};
    const argv=[bridge,options.test?'--test-connection':'--once'];
    options.signal?.throwIfAborted();
    deps.onSpawn?.(argv,env);
    return await new Promise<MailResult>((resolveResult,reject)=> {
      const child=spawn(deps.python??'python3',argv,{env,stdio:['ignore','pipe','pipe'],shell:false});
      let stdout='',stderr='',timedOut=false;
      let killTimer:ReturnType<typeof setTimeout>|undefined;
      const terminate=()=>{child.kill('SIGTERM');killTimer??=setTimeout(()=>child.kill('SIGKILL'),1000);};
      const timer=setTimeout(()=>{timedOut=true;terminate();},deps.timeoutMs??120_000);
      const abort=()=>terminate();options.signal?.addEventListener('abort',abort,{once:true});
      if(options.signal?.aborted)terminate();
      child.stdout.on('data',chunk=>{if(stdout.length<16384)stdout+=chunk.toString();else terminate();});
      child.stderr.on('data',chunk=>{if(stderr.length<4096)stderr+=chunk.toString();});
      let unavailable=false;
      child.on('error',()=>{unavailable=true;});
      child.on('close',code=> {
        clearTimeout(timer);if(killTimer)clearTimeout(killTimer);options.signal?.removeEventListener('abort',abort);
        if(options.signal?.aborted)return reject(new StepFailure('Stopped by the reader.'));
        if(unavailable)return reject(new StepFailure('Python 3 is not available. Install Python 3 to fetch newsletters.'));
        if(timedOut)return reject(new StepFailure('The mailbox did not finish in time. Try again.'));
        if(code!==0) {
          const messages:Record<string,string>={login:'Mailbox login refused. Check the user and password.',tls:'Mailbox TLS failed. Check the host, port, and certificate.',host:'Mailbox host is unreachable or private. Check the host.',folder:'That folder doesn\'t exist on the mailbox. Check the folder name.',timeout:'The mailbox did not answer in time.',core:'Lightcone Forest refused the newsletter upload. Try again; if it keeps happening, check the server log.'};
          // Only the bridge's last stderr line is its JSON error code; warnings may precede it.
          let error='';try{error=JSON.parse(stderr.trim().split('\n').at(-1)??'').error;}catch{/* Never return raw stderr. */}
          return reject(new StepFailure(messages[error]??'The mailbox could not be fetched. Check its settings.'));
        }
        const lines=stdout.trim().split('\n');
        try {
          const result=JSON.parse(lines.at(-1)??'') as MailResult;
          const fields=options.test?['messages'] as const:['accepted','duplicates'] as const;
          if(fields.some(key=>!Number.isSafeInteger(result[key])||result[key]!<0))throw new Error();
          resolveResult(Object.fromEntries(fields.map(key=>[key,result[key]])));
        } catch {reject(new StepFailure('The mailbox returned no result. Try again.'));}
      });
    });
  } finally {await rm(temporary,{recursive:true,force:true});}
}
