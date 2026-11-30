import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./native";
import type { RpcCommand } from "@earendil-works/pi-coding-agent";
import { useWorkspace, type WorkspaceMode } from "./store";
import { normalizeProjectPath } from "./projects";
import { reconnectKeepsTranscript, transcriptLoading, type Event, type RpcSessionState } from "./protocol";
import { findRemoteConnection, type RemoteConnection, type RemoteJson } from "./remote-protocol";
import {
  attachRemoteConnection,
  remoteHostSnapshot,
  resolveRemoteConnection,
  runRemoteHostOperation,
  waitForRemoteConnection,
} from "./remote-runtime";
import {
  REMOTE_CONNECTION_KEY,
  SESSION_FILES_KEY,
  clearEvents,
  connections,
  connectionsFor,
  current,
  dispatch,
  failPending,
  flushEvents,
  fresh,
  loadMessages,
  isLoadingConnection,
  multiAgentModeCommand,
  browserUseModeCommand,
  computerUseModeCommand,
  patch,
  persistSession,
  primeProjection,
  queryClient,
  persistedSessionFile,
  projectActive,
  projectDisconnected,
  readSessionFiles,
  reconnectingProjects,
  refresh,
  request,
  route,
  sessionOwners,
  snapshot,
  snapshotListeners,
  snapshots,
  syncConfiguredProjectRoots,
  syncLiveSessions,
  syncSessionModes,
  syncedModes,
  type Snapshot,
  activeTarget,
} from "./rpc-core";
import { mobileRuntime, native } from "./runtime";

/** Connection lifecycle: start / activate / close a pi process, and the
 * workspace-tab wrappers the shell controller uses. */
export { startConnection, activateConnection, closeConnection };
function describeConnections(connections:readonly RemoteConnection[]){return connections.length?connections.map(item=>item.cwd).join('、'):'无'}
function asConnection(value:RemoteJson|undefined):RemoteConnection|undefined{
 if(typeof value!=='object'||value===null||Array.isArray(value))return undefined
 const {id,cwd}=value as {id?:unknown;cwd?:unknown}
 return typeof id==='string'&&id&&typeof cwd==='string'&&cwd?{id,cwd}:undefined
}
async function closeConnection(id:string,message='连接已关闭'){
 const cwd=connections.get(id)?.cwd,s=current(id)
 if(s.transcript.running){try{await request({type:'clear_queue'},30000,id);await request({type:'abort'},60000,id)}catch{/* process may already be gone */}}
 clearEvents(id);syncedModes.delete(id);connections.delete(id);failPending(id,message);patch(id,{connection:'offline'});snapshots.delete(id)
 if(cwd&&projectActive.get(cwd)===id)projectActive.delete(cwd)
 for(const [file,owner] of [...sessionOwners]) if(owner===id) sessionOwners.delete(file)
 if(mobileRuntime()){if(useWorkspace.getState().connectionId===id){useWorkspace.getState().set({connection:'offline',connectionId:''})};syncLiveSessions();return}
 await invoke('pi_disconnect',{project:id}).catch(()=>{});syncLiveSessions()
}
function activateConnection(id:string,cwd:string){
 const previous=useWorkspace.getState()
 if(previous.connectionId&&previous.connectionId!==id&&connections.has(previous.connectionId))snapshots.set(previous.connectionId,snapshot())
 projectActive.set(cwd,id)
 const saved=snapshots.get(id)??fresh()
 // 空快照 + 正在拉历史：保持骨架屏。否则切回这条连接的第一帧会是一个空
 // transcript，ChatPane 会把它当“新会话”渲染出首页——就是“闪一下首页”。
 // 首页/新会话的 keepTranscript 快照 loading 本来就是 false，不受影响；
 // 有正文的快照永远优先，旧的、没人再收的 loading 仍然收起来。
 const stillLoading = saved.transcript.messages.length === 0 && saved.transcript.loading
   && (saved.connection !== "online" || isLoadingConnection(id))
 useWorkspace.getState().set({...saved,cwd,connectionId:id,panel:'chat',transcript:transcriptLoading(saved.transcript,stillLoading)})
 persistSession(cwd,saved.state?.sessionFile);syncLiveSessions()
 if(saved.connection==='online')void Promise.all([refresh(id),syncSessionModes(id)]).catch(error=>patch(id,{error:String(error)}))
}
async function startConnection(cwd:string,id:string,options?:{restoreLast?:boolean;sessionPath?:string;keepTranscript?:boolean;background?:boolean;signal?:AbortSignal}){
 if(options?.signal?.aborted)throw new DOMException("Aborted","AbortError")
 const token=Symbol(id);connections.set(id,{token,cwd});if(!options?.background)projectActive.set(cwd,id)
 // `keepTranscript` is a recovery of the session already on screen: it goes
 // through the same attach and rehydrate, but does not blank what the user is
 // looking at while it does. See `reconnectKeepsTranscript`.
 patch(id,{connection:'connecting',error:null,transcript:transcriptLoading(current(id).transcript,options?.keepTranscript!==true)})
 if(mobileRuntime()){
  try{
   await attachRemoteConnection(id)
   const state=await request<RpcSessionState>({type:'get_state'},45000,id)
   patch(id,{state})
   patch(id,{connection:'online'})
   // 手机点的是列表里那条会话：连上之后还要真的切过去，否则屏幕上是这条连接
   // 上次那个会话，点位却落在另一个标题上。
   let switchedTo:string|undefined
   if(options?.sessionPath&&options.sessionPath!==state.sessionFile){
    try{await request({type:'switch_session',sessionPath:options.sessionPath},45000,id);switchedTo=options.sessionPath}
    catch{patch(id,{notices:['会话无法读取，已打开新会话']})}
   }
   // The transcript is the heaviest thing a connection carries, and failing to
   // fetch it must not take the connection down with it: the worker is attached
   // and still takes prompts, and re-entering the session retries the history.
   // Treating it as a failed connect is what turned one big `get_messages` into
   // 「连接失败」 and every later tap on the connection doing nothing.
   await loadMessages(id,switchedTo).catch(error=>patch(id,{error:String(error)}))
  }catch(error){connections.delete(id);projectActive.delete(cwd);failPending(id,'连接失败');patch(id,{connection:'offline'});throw error}
  return
 }
 const onEvent=new Channel<{kind:string;payload?:Event;payloads?:Event[];message?:string;code?:number}>()
 onEvent.onmessage=event=>{
  if(connections.get(id)?.token!==token)return
  if(event.kind==='rpc'&&event.payload)dispatch(event.payload,id)
  // Rust 侧把连发的 message_update / tool_execution_update 攒成一批（bridge.rs 的
  // PI_EVENT_BATCH_*）。逐条 dispatch，顺序与逐条 IPC 完全一致，dispatch 内部
  // 仍按帧（可见连接）/ 100ms（后台连接）合并 store 提交。
  if(event.kind==='rpc-batch'&&event.payloads){for(const payload of event.payloads)dispatch(payload,id)}
  if(event.kind==='exit'){const cwd=connections.get(id)?.cwd,s=current(id),detail=event.message?`：${event.message}`:'';flushEvents(id);clearEvents(id);syncedModes.delete(id);connections.delete(id);if(cwd&&projectActive.get(cwd)===id)projectActive.delete(cwd);for(const [file,owner] of [...sessionOwners]) if(owner===id) sessionOwners.delete(file);patch(id,{connection:'offline',error:`Pi 进程已退出（${event.code??'signal'}）${detail}`,transcript:{...s.transcript,running:false,submitted:false,compacting:false,phase:'就绪',turnStartedAt:null}});failPending(id,'Pi 进程已退出')}
  if(event.kind==='protocol_error')patch(id,{error:event.message})
 }
 try{
  // 打开的会话已知路径：先读文件把它画出来（~110ms），不必等 pi 加载完再 serializer
  // 一遍。缓存会记下文件戳与条数，随后 loadMessages 对账后直接采用。
  const beforeEarly=current(id).transcript
  if(options?.sessionPath&&(beforeEarly.loading||beforeEarly.messages.length===0)){
   void primeProjection(options.sessionPath).then(primed=>{if(primed)patch(id,{transcript:primed.transcript})}).catch(()=>undefined)
  }
  await invoke('pi_connect',{cwd,onEvent,connectionId:id})
  if(options?.signal?.aborted){await invoke('pi_disconnect',{project:id}).catch(()=>{});throw new DOMException("Aborted","AbortError")}
  const state=await request<RpcSessionState>({type:'get_state'},45000,id)
  if(connections.get(id)?.token!==token)return
  patch(id,{state})
  // 模式同步不挡连接：发送前 `ensureSessionModes` 会再确认一次键，这里错了也会被纠正。
  void syncSessionModes(id).catch(()=>{})
  // switch_session 成功才有资格把路径当作投影预告：否则先画的会是别人的历史。
  let switchedTo:string|undefined
  if(options?.sessionPath){try{await request({type:'switch_session',sessionPath:options.sessionPath},45000,id);switchedTo=options.sessionPath}catch{patch(id,{notices:['会话无法读取，已打开新会话']})}}
  else if(options?.restoreLast){const previousFile=persistedSessionFile(cwd)||undefined;if(previousFile&&previousFile!==state.sessionFile){try{await request({type:'switch_session',sessionPath:previousFile},45000,id);switchedTo=previousFile}catch{patch(id,{notices:['上次会话无法读取，已打开新会话']})}}}
  await loadMessages(id,switchedTo)
  if(connections.get(id)?.token!==token)return
  patch(id,{connection:'online'})
 }catch(error){
  if(connections.get(id)?.token!==token)return
  connections.delete(id);if(projectActive.get(cwd)===id)projectActive.delete(cwd);failPending(id,'连接失败');await invoke('pi_disconnect',{project:id}).catch(()=>{});patch(id,{connection:'offline',transcript:transcriptLoading(current(id).transcript,false)});throw error
 }
}
export async function connectRemoteConnection(connection:{id:string;cwd:string},workspaceMode:WorkspaceMode='project',options?:{recovery?:boolean}){
 if(!mobileRuntime())throw new Error('远程 connection 只能在移动端使用')
 const previous=useWorkspace.getState();if(previous.connectionId&&previous.connectionId!==connection.id)snapshots.set(previous.connectionId,snapshot())
 projectActive.set(connection.cwd,connection.id)
 const saved=snapshots.get(connection.id)??fresh()
 const keep=reconnectKeepsTranscript({recovery:options?.recovery===true,sameConnection:previous.connectionId===connection.id,hasMessages:saved.transcript.messages.length>0})
 // 快照里可能留着上一条连接没跑完的 loading；这里永远先把它收起来，要不要重新上
 // 骨架屏由 startConnection 按 keep 决定。
 useWorkspace.getState().set({...saved,runtimeTarget:'mobile',cwd:connection.cwd,workspaceMode,connectionId:connection.id,transcript:transcriptLoading(saved.transcript,false)})
 localStorage.setItem('pi-gui.cwd',connection.cwd)
 localStorage.setItem('pi-gui.workspaceMode',workspaceMode)
 localStorage.setItem(REMOTE_CONNECTION_KEY,connection.id)
 // A cached online snapshot does not prove that the current WebSocket is
 // attached to this project. Always attach and rehydrate after switching or
 // reconnecting so events cannot keep flowing from a previously selected id.
 await startConnection(connection.cwd,connection.id,{keepTranscript:keep})
}
export async function setMultiAgentMode(enabled:boolean){
 const previous=useWorkspace.getState().multiAgentEnabled
 useWorkspace.getState().set({multiAgentEnabled:enabled});localStorage.setItem('pi-gui.multiAgentEnabled',String(enabled))
 if(useWorkspace.getState().connection!=='online')return
 try{await request(multiAgentModeCommand(enabled),30000)}
 catch(error){useWorkspace.getState().set({multiAgentEnabled:previous});localStorage.setItem('pi-gui.multiAgentEnabled',String(previous));throw error}
}
export async function setComputerUseMode(enabled:boolean){
 const previous=useWorkspace.getState().computerUseEnabled
 useWorkspace.getState().set({computerUseEnabled:enabled});localStorage.setItem('pi-gui.computerUseEnabled',String(enabled))
 if(useWorkspace.getState().connection!=='online')return
 try{await request(computerUseModeCommand(enabled),30000)}
 catch(error){useWorkspace.getState().set({computerUseEnabled:previous});localStorage.setItem('pi-gui.computerUseEnabled',String(previous));throw error}
}
export async function setBrowserUseMode(enabled:boolean){
 const previous=useWorkspace.getState().browserUseEnabled
 useWorkspace.getState().set({browserUseEnabled:enabled});localStorage.setItem('pi-gui.browserUseEnabled',String(enabled))
 if(useWorkspace.getState().connection!=='online')return
 try{await request(browserUseModeCommand(enabled),30000)}
 catch(error){useWorkspace.getState().set({browserUseEnabled:previous});localStorage.setItem('pi-gui.browserUseEnabled',String(previous));throw error}
}
/**
 * 手机端要「这个项目现在由电脑端哪条连接服务」。
 *
 * 手机上的连接 id 是电脑端起的，本地没有 id 可以自己编：任何
 * `${cwd}#<uuid>` 直接 attach 都只会拿到「桌面连接不存在或已经关闭」。所以
 * 所有入口（切项目、开会话、起后台会话）统一走这里 —— 先看快照，再让 Host
 * resolve（它掌握路径的规范写法），还没有就让电脑端把这个项目真的打开，最后等
 * 连接出现。拿回来的 `id` 才是能 attach、能发 `pi.command` 的那个。
 */
export async function resolveWorkspaceConnection(cwd:string):Promise<RemoteConnection>{
 const snapshot=await remoteHostSnapshot()
 if(snapshot.theme||snapshot.machineName)useWorkspace.getState().set({...snapshot.theme?{remoteTheme:snapshot.theme}:{},...snapshot.machineName?{remoteMachineName:snapshot.machineName}:{}})
 let connection=findRemoteConnection(snapshot.connections,cwd)
 if(!connection){
  // 快照里只有电脑端发布过的字符串，认不出同一个目录的两种写法；路径身份由
  // 电脑端说了算（登记的是 `/tmp/demo`，worker 报的是 `/private/tmp/demo`）。
  connection=await resolveRemoteConnection(cwd)
 }
 if(!connection){
  // 侧栏列的是电脑端整个项目表，但只有活着的连接才能 attach：让电脑端像在它
  // 自己窗口里点一下那样打开这个项目，答案里带连接就省掉等待。
  let opened:RemoteConnection|undefined
  try{opened=asConnection(await runRemoteHostOperation({name:'project.open',path:cwd}))}
  catch(error){throw new Error(`电脑端无法打开这个项目：${error instanceof Error?error.message:error}`)}
  connection=opened??await waitForRemoteConnection(cwd)
 }
 if(!connection)throw new Error(`电脑端没有这个项目的活动连接：${cwd}（电脑端当前连接：${describeConnections(snapshot.connections)}）`)
 return connection
}
export async function connect(cwd:string,workspaceMode:WorkspaceMode=useWorkspace.getState().workspaceMode,options?:{restoreLast?:boolean}){
 const restoreLast=options?.restoreLast!==false
 if(!native&&!mobileRuntime())throw new Error('请在桌面应用中选择项目')
 if(mobileRuntime()){
  const connection=await resolveWorkspaceConnection(cwd)
  // 电脑端的主目录就是「主目录」，哪怕调用方（项目列表、会话恢复）说的是 project：
  // 手机以前没有主页这个概念，整条主目录连接都被当成一个叫用户名的项目。
  const home=useWorkspace.getState().homeDir
  const mode:WorkspaceMode=home&&normalizeProjectPath(connection.cwd)===normalizeProjectPath(home)?'home':workspaceMode
  await connectRemoteConnection(connection,mode)
  if(mode==='project')await syncConfiguredProjectRoots(cwd)
  return
 }
 cwd=normalizeProjectPath(cwd)
 const previous=useWorkspace.getState();if(previous.connectionId)snapshots.set(previous.connectionId,snapshot())
 const id=projectActive.get(cwd)??cwd
 const saved=snapshots.get(id)??fresh();useWorkspace.getState().set({...saved,cwd,workspaceMode,connectionId:id})
 localStorage.setItem('pi-gui.cwd',cwd)
 localStorage.setItem('pi-gui.workspaceMode',workspaceMode)
 if(connections.has(id)&&saved.connection==='online'){
  try{await Promise.all([refresh(id),syncSessionModes(id)]);if(workspaceMode==='project')await syncConfiguredProjectRoots(cwd,id);return}
  catch{await closeConnection(id,'项目连接已失效')}
 }
 await startConnection(cwd,id,{restoreLast})
 if(workspaceMode==='project')await syncConfiguredProjectRoots(cwd,id)
}
/** 桌面 bootstrap：只确定当前范围，不启动 pi 进程。连接由 shell 的面上层按需拉起。 */
export function setDesktopScope(cwd:string,workspaceMode:WorkspaceMode){
 const path=normalizeProjectPath(cwd)
 localStorage.setItem('pi-gui.cwd',path)
 localStorage.setItem('pi-gui.workspaceMode',workspaceMode)
 useWorkspace.getState().set({cwd:path,workspaceMode})
 return path
}
/**
 * A call that may repair the project connection before giving up.
 *
 * `项目尚未连接` means the Rust registry holds no pi worker under the id the
 * command routed to — the process exited, or a session switch replaced it and
 * the new one is still starting. Only the connection the shell is projecting is
 * worth reconnecting for: a background pane's id is fixed, and reconnecting the
 * workspace would not bring that id back.
 */
export async function requestWithRecovery<T=unknown>(command:RpcCommand,timeoutMs=30000,target=activeTarget()):Promise<T>{
 try{return await request<T>(command,timeoutMs,target)}catch(error){
  const workspace=useWorkspace.getState()
  if(!projectDisconnected(error)||mobileRuntime()||!workspace.cwd||!isProjectedConnection(target))throw error
  await reconnectProject(workspace.cwd,workspace.workspaceMode)
  return request<T>(command,timeoutMs,retryTarget(target))
 }
}
/**
 * Whether this call acts on the connection the shell is projecting.
 *
 * Compared through `route` on both sides: a caller may pass the project path
 * while the store holds the connection id (or nothing at all, before the first
 * process is registered), and those are the same connection.
 */
function isProjectedConnection(target:string){
 const workspace=useWorkspace.getState()
 return route(target)===route(workspace.connectionId||workspace.cwd)
}
/** Reconnecting one project shares a single attempt: concurrent polls must not each spawn a pi process. */
function reconnectProject(cwd:string,workspaceMode:WorkspaceMode){
 const running=reconnectingProjects.get(cwd)
 if(running)return running
 const task=connect(cwd,workspaceMode).finally(()=>reconnectingProjects.delete(cwd))
 reconnectingProjects.set(cwd,task)
 return task
}
/**
 * Where the retry goes.
 *
 * A reconnect can land on a different id: when the worker died, `connect` falls
 * back to the project path. The id the caller held then has no process at all,
 * and retrying it would only reproduce the same error.
 */
function retryTarget(target:string){
 if(connections.has(target))return target
 const workspace=useWorkspace.getState()
 return workspace.connectionId||workspace.cwd
}
export async function disconnect(){const cwd=useWorkspace.getState().cwd;await Promise.all(connectionsFor(cwd).map(id=>closeConnection(id,'项目已断开')));projectActive.delete(cwd);useWorkspace.getState().set({...fresh(),cwd,connectionId:'',workspaceMode:useWorkspace.getState().workspaceMode})}
export async function forgetProject(project:string){
 await Promise.all(connectionsFor(project).map(id=>closeConnection(id,'项目已移除')))
 projectActive.delete(project)
 queryClient.removeQueries({predicate:query=>query.queryKey.includes(project)})
 const files=readSessionFiles();delete files[project];localStorage.setItem(SESSION_FILES_KEY,JSON.stringify(files))
 if(useWorkspace.getState().cwd===project)useWorkspace.getState().set({...fresh(),cwd:'',connectionId:''})
}
export function hasWorkspaceConnection(id: string) { return Boolean(id) && connections.has(id) }
/** 某个会话文件当前挂在哪条活着的连接上（没有就返回空）。 */
export function connectionOwningSession(sessionPath: string): string {
 const owner = sessionOwners.get(sessionPath)
 return owner && connections.has(owner) ? owner : ""
}
export function workspaceConnectionIds() { return [...connections.keys()] }
/** Start a workspace's pi process without stealing the project's route.
 *  `background` keeps the new connection off the project route entirely: the
 *  Inbox Ask pane runs a session the workspace never asked for, and landing the
 *  workspace on it after closing the Inbox would swap the conversation the user
 *  was reading. */
export async function openWorkspaceConnection(cwd: string, id: string, options?: { sessionPath?: string; restoreLast?: boolean; keepTranscript?: boolean; background?: boolean }): Promise<string> {
 if (!mobileRuntime()) { await startConnection(cwd, id, options); return id }
 // 手机上的面板拿到的 id 通常是本地编的（`<cwd>#<uuid>`）：电脑端不认识它，
 // attach 只会得到「桌面连接不存在或已经关闭」。先问出电脑端那条真实连接，把
 // 脚手架（快照 / 项目路由 / 当前投影）都搬到它名下，再从它 attach。
 const connection = await resolveWorkspaceConnection(cwd)
 if (connection.id !== id) {
  const pending = snapshots.get(id)
  if (pending && !snapshots.has(connection.id)) snapshots.set(connection.id, pending)
  snapshots.delete(id)
  if (useWorkspace.getState().connectionId === id) useWorkspace.getState().set({ connectionId: connection.id })
 }
 projectActive.set(connection.cwd, connection.id)
 await startConnection(connection.cwd, connection.id, options)
 return connection.id
}
/** Make an existing connection the active projection again. */
export function focusWorkspaceConnection(id: string, cwd: string) {
 if (!id) return
 if (connections.has(id)) { activateConnection(id, cwd); return }
 projectActive.set(cwd, id)
}
/** Keep a background workspace's process from owning the project route. */
export function restoreProjectRoute(cwd: string, id: string) { if (connections.has(id)) projectActive.set(cwd, id) }
export async function closeWorkspaceConnection(id: string, message = '工作区已关闭') {
 if (id && connections.has(id)) await closeConnection(id, message)
}

/* ------------------------------------------------------------------ *
 * Session panes: a pane can show any connection, not just the projected one.
 * `snapshots` already holds a full projection per connection; these expose it.
 * ------------------------------------------------------------------ */
export function subscribeSnapshot(id: string, listener: () => void) {
 if (!id) return () => {}
 let set = snapshotListeners.get(id)
 if (!set) { set = new Set(); snapshotListeners.set(id, set) }
 set.add(listener)
 return () => { const current = snapshotListeners.get(id); if (!current) return; current.delete(listener); if (current.size === 0) snapshotListeners.delete(id) }
}
export function connectionSnapshot(id: string): Snapshot | null { return id ? snapshots.get(id) ?? null : null }
export function connectionCwd(id: string): string | null { return connections.get(id)?.cwd ?? null }
/** Writes from a pane that is showing a background connection. */
export function patchConnectionSnapshot(id: string, value: Partial<Snapshot>) { if (id) patch(id, value) }
export function primeConnectionSnapshot(id: string) { if (id && !snapshots.has(id)) snapshots.set(id, fresh()) }
