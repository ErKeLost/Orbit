// Invoked by the Rust shadow_ipc E2E test. Only the model provider is simulated.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const fixture = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const resources = resolve(import.meta.dirname, '../src-tauri/resources');
const requests = { A: 0, B: 0 };
let releaseB, sawB;
const bMayFinish = new Promise(resolve => { releaseB = resolve; });
const bWrote = new Promise(resolve => { sawB = resolve; });
const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, model } = JSON.parse(body);
    const text = JSON.stringify(messages);
    const side = text.includes('unique-session-B') ? 'B' : 'A';
    const count = ++requests[side];
    if (side === 'B' && count === 2) { sawB(); await bMayFinish; }
    let tool;
    if (count === 1) tool = ['write', {path:'a.txt', content:`${side}\n`}];
    if (side === 'B' && count === 3 && text.includes('MERGE_CONFLICT')) {
      assert.match(readFileSync(join(fixture.sessions[1].roots[0].worktreePath, 'a.txt'), 'utf8'), /<<<<<<</);
      tool = ['write', { path:'a.txt', content:'A + B\n' }];
    }
    res.writeHead(200, {'content-type':'text/event-stream'});
    const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id:`call-${side}-${count}`,object:'chat.completion.chunk',created:1,model,choices:[{ index:0, delta, finish_reason }] })}\n\n`);
    emit({role:'assistant'});
    if (tool) emit({tool_calls:[{index:0,id:`tool-${side}-${count}`,type:'function',function:{name:tool[0],arguments:JSON.stringify(tool[1])}}]});
    else emit({content:'Done.'});
    emit({}, tool ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  } catch (error) { console.error(error); res.writeHead(500).end(); }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const agent = join(fixture.directory, 'agent');
mkdirSync(agent);
writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'fixture-only',models:[{id:'fixture-model',contextWindow:128000,maxTokens:4096}]}}}));
writeFileSync(join(agent,'settings.json'),JSON.stringify({defaultProvider:'fixture',defaultModel:'fixture-model',compaction:{enabled:false},defaultProjectTrust:'no'}));
const workers = [];
function launch(session, file) {
  const cwd = session.roots[0].worktreePath;
  const child = spawn(process.execPath, [join(resources,'pi-runtime/cli.js'),'--mode','rpc','--offline','--no-extensions','--extension',join(resources,'pi-runtime/gui-extension.mjs'),'--session',file,'--provider','fixture','--model','fixture-model'], {
    cwd, stdio:['pipe','pipe','pipe'], env:{...process.env,PI_CODING_AGENT_DIR:agent,NODE_PATH:join(resources,'node_modules'),ORBIT_SHADOW_IPC_PORT:String(fixture.port),ORBIT_SHADOW_IPC_TOKEN:fixture.token,ORBIT_SHADOW_CONNECTION_ID:session.sessionId,ORBIT_SHADOW_V3_SESSION_ID:session.sessionId,ORBIT_SHADOW_V3_ROOT_MAP:JSON.stringify(Object.fromEntries(session.roots.map(root=>[root.rootPath,root.worktreePath])))}
  });
  let seq=0, stderr='';
  const pending=new Map(), events=[];
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  createInterface({input:child.stdout}).on('line',line=>{
    let event; try {event=JSON.parse(line);} catch {return;}
    events.push(event);
    if(event.type==='response'&&pending.has(event.id)){
      const {ok,fail}=pending.get(event.id);pending.delete(event.id);
      if(event.success)ok(event.data);else fail(new Error(event.error));
    }
  });
  child.once('exit',code=>{for(const {fail} of pending.values())fail(new Error(`Pi exited ${code}: ${stderr}`));pending.clear();});
  const worker={child,events,request(command){return new Promise((ok,fail)=>{const id=String(++seq);pending.set(id,{ok,fail});child.stdin.write(JSON.stringify({...command,id})+'\n');});},diagnostics:()=>stderr};
  workers.push(worker);
  return worker;
}
async function waitFor(worker, predicate) {
  for (let i=0;i<600;i++) {
    const event=worker.events.find(predicate);if(event)return event;
    if(worker.child.exitCode!==null)throw new Error(worker.diagnostics());
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error(`Timed out: ${worker.diagnostics()}\n${JSON.stringify(worker.events.slice(-10))}`);
}
const shadowStatus = name => event => event.type==='extension_ui_request'&&event.statusKey==='gui-shadow-checkpoint'&&JSON.parse(event.statusText).status===name;
const deadline=setTimeout(()=>{console.error('V3 RPC E2E timed out'); for(const {child} of workers)child.kill(); server.closeAllConnections();process.exit(1);},60000);
try {
  const [a,b]=fixture.sessions.map((session,index)=>launch(session,fixture.files[index]));
  for (const [index,worker] of [a,b].entries()) {
    const state=await worker.request({type:'get_state'});
    assert.equal(state.sessionId,fixture.sessions[index].sessionId);
    assert.equal(state.sessionFile,fixture.files[index]);
  }
  const history=await a.request({type:'get_messages'});
  assert.match(JSON.stringify(history),/legacy conversation witness/);
  const bash=await a.request({type:'bash',command:'pwd',excludeFromContext:true});
  assert.equal(bash.output.trim(),fixture.sessions[0].roots[0].worktreePath);
  await b.request({type:'prompt',message:'unique-session-B'});
  await Promise.race([bWrote,waitFor(b, shadowStatus('begin_failed')).then(()=>{throw new Error('Run begin failed');})]);
  // External editor change while B's run is active: Watcher must record it
  // without blocking B, and A's repeated run must reconcile it into Main.
  writeFileSync(join(fixture.original,'external-live.txt'),'during active run\n');
  await new Promise(resolve=>setTimeout(resolve,700));
  await a.request({type:'prompt',message:'unique-session-A'});
  await waitFor(a,shadowStatus('completed'));
  assert.equal(requests.A,2,'normal merge must not trigger extra inference');
  assert.equal(readFileSync(join(fixture.original,'a.txt'),'utf8'),'A\n');
  releaseB();
  await waitFor(b,shadowStatus('conflict_resolving'));
  await waitFor(b,shadowStatus('completed'));
  assert.equal(requests.B,4);
  assert.equal(readFileSync(join(fixture.original,'a.txt'),'utf8'),'A + B\n');
  assert.equal(readFileSync(join(fixture.original,'external-live.txt'),'utf8'),'during active run\n');
  // A further user message on A takes the startup/Session Open reconciliation
  // path: its Worktree aligns to latest Main including the external file, and
  // a no-op turn adds no extra inference.
  const completedBefore=a.events.filter(shadowStatus('completed')).length;
  await a.request({type:'prompt',message:'check external reconciliation'});
  await waitFor(a, event=>shadowStatus('completed')(event)&&a.events.filter(shadowStatus('completed')).indexOf(event)>=completedBefore);
  assert.equal(requests.A,3,'external reconciliation must not add model calls');
  const external=await a.request({type:'bash',command:'cat external-live.txt',excludeFromContext:true});
  assert.equal(external.output.trim(),'during active run');
  assert.equal(readFileSync(join(fixture.original,'external-live.txt'),'utf8'),'during active run\n');
  b.child.stdin.end();await once(b.child,'exit');
  const reopened=launch(fixture.sessions[1],fixture.files[1]);
  assert.equal((await reopened.request({type:'get_state'})).sessionId,fixture.sessions[1].sessionId);
  assert.match(JSON.stringify(await reopened.request({type:'get_messages'})),/MERGE_CONFLICT/);
  console.log('Pi RPC E2E: migrated history, Worktree cwd, concurrent sessions, automatic merge, same-session conflict repair and reopen verified.');
} finally {
  clearTimeout(deadline);
  for(const {child} of workers)if(child.exitCode===null)child.kill();
  server.closeAllConnections();server.close();
}
