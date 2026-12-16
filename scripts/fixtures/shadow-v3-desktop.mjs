import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Composer } from '/src/features/chat/Composer.tsx';
import { SessionScope } from '/src/features/shell/session-scope.tsx';
import { request, connections, current, route } from '/src/lib/rpc-core.ts';
import { openWorkspaceConnection, closeConnection, focusWorkspaceConnection } from '/src/lib/rpc-connection.ts';
import { changeSession, listSessions, deleteSession } from '/src/lib/rpc-session.ts';
import { useWorkspace } from '/src/lib/store.ts';
import { invoke } from '/src/lib/native.ts';
import { useProjects } from '/src/lib/projects.ts';
// Loaded only by the opt-in desktop E2E page, never by Orbit's main page.
const position = new URL(import.meta.url);
position.pathname = position.pathname.slice(0, position.pathname.lastIndexOf('/') + 1);
const fixture = await (await fetch(new URL('fixture.json', position))).json();
const file = path => new URL(path, position);
const fail=(cond,label)=>{if(!cond)throw new Error(label);};
let events=[];
const mark=(...args)=>{events.push(args);console.log('V3 E2E',...args);};
const status=(target)=>JSON.parse(current(target).statuses['gui-shadow-checkpoint']||'{}');
const wait=async (condition,label)=>{for(let i=0;i<500;i++){if(condition())return;await new Promise(r=>setTimeout(r,50));}throw new Error(`${label} timeout ${JSON.stringify([...connections.keys()].map(id=>[id,status(id),current(id).error]))}`);};
// Exercise the composer and its connection/draft guards in the real webview.
async function clickSend(connectionId, message) {
 const host=document.body.appendChild(document.createElement('div'));
 const root=createRoot(host);
 const queries=new QueryClient();
 try {
  root.render(createElement(QueryClientProvider,{client:queries},createElement(SessionScope,{connectionId},createElement(Composer,{onSubmitted:()=>{}}))));
  await wait(()=>host.querySelector('textarea'),'composer mount');
  const field=host.querySelector('textarea');
  field.focus();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,message);
  field.dispatchEvent(new Event('input',{bubbles:true}));
  const send=()=>host.querySelector('button[aria-label="发送"]');
  await wait(()=>send()&&!send().disabled,'send enabled');
  send().click();
  await wait(()=>current(connectionId).transcript.messages.some(row=>row.message.role==='user'&&JSON.stringify(row.message.content).includes(message)),'prompt received');
 } finally { root.unmount(); queries.clear(); host.remove(); }
}
const run=async()=>{
 // CEF's dev runner can replace the initial document while attaching HMR.
 // Defer worker ownership until that initial navigation has settled.
 await new Promise(resolve=>setTimeout(resolve,2500));
 const {original,extra,legacy,id}=fixture;
 useWorkspace.getState().set({runtimeTarget:'desktop'});
 useProjects.setState({projects:[{path:original,name:'V3 fixture',roots:[extra]}]});
 for(const {id:project} of await invoke('pi_process_stats')) await invoke('pi_disconnect',{project});
 mark('opening legacy');
 const a=await openWorkspaceConnection(original,'desktop-test-a',{sessionPath:legacy});
 focusWorkspaceConnection(a,original);
 const state=await request({type:'get_state'},15000,a);
 fail(state.sessionId===id&&state.sessionFile===legacy,'legacy identity');
 fail(JSON.stringify(await request({type:'get_messages'},15000,a)).includes('legacy desktop witness'),'legacy witness');
 fail((await listSessions(original)).some(row=>row.path===legacy),'legacy listed under original');
 const pwd=await request({type:'bash',command:'pwd',excludeFromContext:true},15000,a);
 fail(pwd.output.includes('/shadow-git/v3/worktrees/'),'real cwd '+pwd.output);
 const checkout=pwd.output.trim();
 const restoredRow=(await listSessions(checkout)).find(row=>row.path===legacy);
 fail(restoredRow?.cwd===original,'history row must open under the original project');
 await invoke('pi_prewarm',{cwd:checkout,roots:[checkout,extra]});
 mark('legacy opened',checkout);
 mark('routing before new',useWorkspace.getState().cwd,useWorkspace.getState().connectionId,route(original),[...connections.entries()],await invoke('pi_process_stats'));
 const bFromOldScope=await openWorkspaceConnection(checkout,'desktop-stale-scope');
 const probeState=await request({type:'get_state'},15000,bFromOldScope);
 const probeRecord=await invoke('shadow_v3_get_session',{sessionId:probeState.sessionId});
 fail(probeRecord.roots.length===1&&probeRecord.roots[0].rootPath===original,'new session launched from stale checkout must use original root once');
 await closeConnection(bFromOldScope,'stale scope verified');
 await changeSession({type:'new_session'});
 mark('new session command returned',useWorkspace.getState().connectionId);
 const b=useWorkspace.getState().connectionId;
 fail(b!==a,'new session received matching Host worker');
 const newState=await request({type:'get_state'},15000,b);
 fail(newState.sessionId!==id&&newState.sessionFile!==legacy,'new transcript');
 await changeSession({type:'switch_session',sessionPath:legacy});
 mark('switch session command returned',useWorkspace.getState().connectionId);
 const reopened=useWorkspace.getState().connectionId;
 fail((await request({type:'get_state'},15000,reopened)).sessionId===id,'switch restored legacy');
 fail((await request({type:'bash',command:'pwd',excludeFromContext:true},15000,reopened)).output===pwd.output,'same worktree on switch');
 const bx=await openWorkspaceConnection(original,'desktop-test-b',{sessionPath:newState.sessionFile,background:true});
 await clickSend(bx,'desktop-session-B');
 await wait(()=>status(bx).status==='checkpointed','first B checkpoint');
 await clickSend(reopened,'desktop-session-A');
 await wait(()=>status(reopened).status==='completed','A complete');
 await fetch(fixture.releaseUrl,{method:'POST'});
 await wait(()=>status(bx).status==='completed','B complete');
 const final=await (await fetch(file('project/a.txt?nocache='+Date.now()))).text();
 fail(final==='A+B\n','same-session repair synced; got '+final);
 fail(await (await fetch(file('extra/side.txt?nocache='+Date.now()))).text()==='extra root updated\n','extra root synced');
 const cps=await invoke('shadow_v3_list_checkpoints',{sessionId:newState.sessionId});
 fail(cps.length>=4&&new Set(cps.map(x=>x.runId)).size===1,'same-Run repair');
 const diffs=await invoke('shadow_git_turn_changes',{sessionId:newState.sessionId,sinceMs:1});
 fail(diffs.some(file=>file.path===original+'/a.txt'&&file.patch.includes('A+B')),'V3 turn diff');
 fail(JSON.stringify(await request({type:'get_messages'},15000,bx)).includes('MERGE_CONFLICT'),'repair transcript');
 mark('parallel real Pi sessions and repair',cps.length);
 await closeConnection(bx,'test done');
 await deleteSession(newState.sessionFile);
 fail(await invoke('shadow_v3_get_session',{sessionId:newState.sessionId})===null,'removed V3 metadata');
 await closeConnection(reopened,'test done');
 return {ok:true,events};
};
try{const result=await run();await fetch(fixture.resultUrl,{method:'POST',body:JSON.stringify(result)});console.log(result);}
catch(error){await fetch(fixture.resultUrl,{method:'POST',body:JSON.stringify({ok:false,error:String(error),stack:error.stack,events})});console.error(error);}
