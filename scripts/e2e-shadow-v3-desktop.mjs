#!/usr/bin/env node
// macOS desktop E2E. Runs the real CEF window, frontend routing, Tauri Host,
// bundled Pi and Shadow Git. Only the model endpoint is deterministic.
// ORBIT_NODE_PATH must identify a standalone Node >=22.19 (not Homebrew's
// dynamically linked launcher). No installed Orbit data/settings are changed.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') throw new Error('This desktop fixture currently supports macOS only.');
const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const port=Number(process.env.ORBIT_E2E_PORT||15291);
const executable=process.env.ORBIT_NODE_PATH;
if(!executable||!existsSync(executable))throw new Error('Set ORBIT_NODE_PATH to a standalone Node >=22.19.');
mkdirSync(join(root,'work'),{recursive:true});
const dir=realpathSync(mkdtempSync(join(root,'work/shadow-v3-e2e-')));
const relative=dir.slice(root.length+1).replaceAll('\\','/');
const agent=join(dir,'agent'), original=join(dir,'project'), extra=join(dir,'extra');
for(const path of [agent,original,extra])mkdirSync(path,{recursive:true});
writeFileSync(join(original,'a.txt'),'before\n');
writeFileSync(join(extra,'side.txt'),'before\n');
const id=randomUUID(), identifier=`ai.pi.gui.v3-e2e-${id}`;
const sessions=join(agent,'sessions',`--${original.slice(1).replace(/[\\/:]/g,'-')}--`);
mkdirSync(sessions,{recursive:true});
const legacy=join(sessions,'legacy.jsonl');
writeFileSync(legacy,[{type:'session',version:3,id,cwd:original,timestamp:'2026-01-01T00:00:00Z'},{type:'message',id:'legacy01',parentId:null,timestamp:'2026-01-01T00:00:00Z',message:{role:'user',content:[{type:'text',text:'legacy desktop witness'}],timestamp:1767225600000}}].map(x=>JSON.stringify(x)).join('\n')+'\n');
let done, fail, releaseB;
const finished=new Promise((ok,no)=>{done=ok;fail=no;});
const bCanFinish=new Promise(resolve=>{releaseB=resolve;});
const requests={};
const server=createServer(async(req,res)=>{
 try {
  const cors={'access-control-allow-origin':`http://127.0.0.1:${port}`,'access-control-allow-methods':'POST','access-control-allow-headers':'content-type'};
  if(req.method==='OPTIONS'){res.writeHead(204,cors).end();return;}
  let body='';for await(const chunk of req)body+=chunk;
  if(req.url==='/release'){releaseB();res.writeHead(200,cors).end();return;}
  if(req.url==='/result'){
   const result=JSON.parse(body);writeFileSync(join(dir,'result.json'),JSON.stringify({...result,requests},null,2));
   res.writeHead(200,cors).end();
   if(result.ok)done(result);else fail(new Error(result.error));
   return;
  }
  const {messages,model}=JSON.parse(body), text=JSON.stringify(messages);
  const side=text.includes('desktop-session-B')?'B':'A';
  const count=requests[side]=(requests[side]??0)+1;
  if(side==='B'&&count===2)await bCanFinish;
  const writes=count===1?[[join(original,'a.txt'),`${side}\n`],...(side==='A'?[[join(extra,'side.txt'),'extra root updated\n']]:[])]:side==='B'&&count===3&&text.includes('MERGE_CONFLICT')?[[join(original,'a.txt'),'A+B\n']]:[];
  console.log(`model fixture: ${side} request ${count}, ${writes.length} writes`);
  res.writeHead(200,{'content-type':'text/event-stream'});
  const emit=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:`call-${side}-${count}`,object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason}]})}\n\n`);
  emit({role:'assistant'});
  if(writes.length)emit({tool_calls:writes.map(([path,content],index)=>({index,id:`write-${side}-${count}-${index}`,type:'function',function:{name:'write',arguments:JSON.stringify({path,content})}}))});
  else emit({content:'Done.'});
  emit({},writes.length?'tool_calls':'stop');res.end('data: [DONE]\n\n');
 }catch(error){res.writeHead(500).end();fail(error);}
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const endpoint=`http://127.0.0.1:${server.address().port}`;
writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:endpoint+'/v1',api:'openai-completions',apiKey:'fixture-only',models:[{id:'fixture-model',contextWindow:128000,maxTokens:4096}]}}}));
writeFileSync(join(agent,'settings.json'),JSON.stringify({defaultProvider:'fixture',defaultModel:'fixture-model',compaction:{enabled:false},defaultProjectTrust:'no'}));
writeFileSync(join(dir,'fixture.json'),JSON.stringify({id,legacy,original,extra,resultUrl:endpoint+'/result',releaseUrl:endpoint+'/release'}));
copyFileSync(join(root,'scripts/fixtures/shadow-v3-desktop.mjs'),join(dir,'desktop.mjs'));
writeFileSync(join(dir,'index.html'),`<!doctype html><html><head><meta charset="UTF-8"><title>Orbit V3 Desktop E2E</title></head><body><h1>Orbit V3 Desktop E2E</h1><p>Isolated fixture running. Results are written to result.json.</p><script>window.addEventListener('error',event=>fetch(${JSON.stringify(endpoint+'/result')},{method:'POST',body:JSON.stringify({ok:false,error:event.message,filename:event.filename,line:event.lineno})}));window.addEventListener('unhandledrejection',event=>fetch(${JSON.stringify(endpoint+'/result')},{method:'POST',body:JSON.stringify({ok:false,error:String(event.reason)})}));</script><script type="module" src="/${relative}/desktop.mjs"></script></body></html>`);
// Intercept only the Vite document response, not any production source file.
// Some CEF dev launches resolve a configured window URL back to the root.
// Both paths must load the isolated fixture instead of booting the normal app.
const viteConfig=join(dir,'vite.config.mjs');
writeFileSync(viteConfig, `import base from '../../vite.config.ts';\nexport default {...base, server:{...base.server,port:${port}},plugins:[...base.plugins,{name:'shadow-v3-e2e-page',configureServer(server){server.middlewares.use((req,res,next)=>{if(req.url==='/'||req.url==='/index.html')req.url='/${relative}/index.html';next()})}}]};\n`);
const config={identifier,productName:'Orbit V3 E2E',build:{devUrl:`http://127.0.0.1:${port}`,beforeDevCommand:`bun run dev --config ${JSON.stringify(viteConfig)}`}};
const env={...process.env,ORBIT_NODE_PATH:executable,ORBIT_AX_CONTROL_PREBUILT:'1',ORBIT_BROWSER_HOME:join(dir,'browser'),PI_CODING_AGENT_DIR:agent,ORBIT_WORKTREE_SETUP_ALLOW:'0'};
delete env.ORBIT_DEV_PORT;
console.log('Fixture directory:',dir);
const app=spawn(process.execPath,[join(root,'scripts/tauri.mjs'),'dev','--no-watch','--config',JSON.stringify(config)],{
 cwd:root,detached:true,stdio:['ignore','pipe','pipe'],env
});
const logPath=join(dir,'desktop.log');
const {appendFileSync}=await import('node:fs');
app.stdout.on('data',data=>appendFileSync(logPath,data));app.stderr.on('data',data=>appendFileSync(logPath,data));
app.on('error',fail);app.on('exit',code=>fail(new Error(`Desktop exited ${code}; see ${logPath}`)));
const timeout=setTimeout(()=>fail(new Error(`Desktop E2E timed out; see ${logPath}`)),300000);
try{await finished;console.log('PASS: real desktop Host/Pi V3 lifecycle. Evidence:',join(dir,'result.json'));}
catch(error){console.error(error);process.exitCode=1;}
finally{clearTimeout(timeout);try{process.kill(-app.pid,'SIGTERM');}catch{}server.closeAllConnections();server.close();}
