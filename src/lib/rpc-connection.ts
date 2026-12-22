import { writeLocalState } from "./local-state";
import { persistState } from "./persistent";
import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./native";
import type { RpcCommand } from "@earendil-works/pi-coding-agent";
import { useWorkspace, type WorkspaceMode } from "./store";
import type { IntelligentUiMode } from "../features/iui/models";
import { normalizeProjectPath, sessionPathKey } from "./projects";
import { owningProject } from "./worktree-projects";
import { reconnectKeepsTranscript, sameModel, transcriptLoading, withPendingModel, type Event, type RpcSessionState } from "./protocol";
import { findRemoteConnection, type RemoteConnection, type RemoteJson } from "./remote-protocol";
import { persistDefaultModel } from "./rpc-projects";
import {
  attachRemoteConnection,
  remoteHostSnapshot,
  resolveRemoteConnection,
  runRemoteHostOperation,
  waitForRemoteConnection,
} from "./remote-runtime";
import {
  REMOTE_CONNECTION_KEY,
  clearEvents,
  connections,
  connectionsFor,
  connectionsForProject,
  isolatedRootConnections,
  isolatedModeConnections,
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
  syncIntelligentUiMode,
  patch,
  persistSession,
  pendingModel,
  pendingModels,
  projectKey,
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
  notifySnapshot,
  snapshots,
  settleModel,
  syncConfiguredProjectRoots,
  syncLiveSessions,
  ensureSessionModes,
  syncedModes,
  loadGenerations,
  ownTranscript,
  connectionHandoffs,
  closingConnections,
  transcriptOwners,
  deferredModels,
  deferredThinkingLevels,
  type Snapshot,
  activeTarget,
  writeSessionFiles,
} from "./rpc-core";
import { mobileRuntime, native, report } from "./runtime";

/** Connection lifecycle: start / activate / close a pi process, and the
 * workspace-tab wrappers the shell controller uses. */
export { startConnection, activateConnection, closeConnection };
function describeConnections(connections:readonly RemoteConnection[]){return connections.length?connections.map(item=>item.cwd).join('、'):'无'}
function asConnection(value:RemoteJson|undefined):RemoteConnection|undefined{
 if(typeof value!=='object'||value===null||Array.isArray(value))return undefined
 const {id,cwd}=value as {id?:unknown;cwd?:unknown}
 return typeof id==='string'&&id&&typeof cwd==='string'&&cwd?{id,cwd}:undefined
}
/**
 * 关一条连接。同一条连接并发关两次共用同一个 promise（以前两次都会各自 abort 一遍），
 * 并且从发发起就登记在 `closingConnections` 里：要重新打开这个会话的调用方据此等它关完。
 */
function closeConnection(id:string,message='连接已关闭'){
 const running=closingConnections.get(id)
 if(running)return running
 const task=runCloseConnection(id,message).finally(()=>{if(closingConnections.get(id)===task)closingConnections.delete(id)})
 closingConnections.set(id,task)
 return task
}
async function runCloseConnection(id:string,message='连接已关闭'){
 const cwd=connections.get(id)?.cwd,s=current(id)
 if(s.transcript.running){try{await request({type:'clear_queue'},30000,id);await request({type:'abort'},60000,id)}catch{/* process may already be gone */}}
 clearEvents(id);syncedModes.delete(id);isolatedRootConnections.delete(id);isolatedModeConnections.delete(id);pendingModels.delete(id);deferredModels.delete(id);deferredThinkingLevels.delete(id);connections.delete(id);transcriptOwners.delete(id);connectionHandoffs.delete(id);loadGenerations.delete(id);failPending(id,message);patch(id,{connection:'offline'});snapshots.delete(id);notifySnapshot(id)
 if(cwd&&projectActive.get(cwd)===id)projectActive.delete(cwd)
 for(const [file,owner] of [...sessionOwners]) if(owner===id) sessionOwners.delete(file)
 if(mobileRuntime()){if(useWorkspace.getState().connectionId===id){useWorkspace.getState().set({connection:'offline',connectionId:''})};syncLiveSessions();return}
 await invoke('pi_disconnect',{project:id}).catch(()=>{});syncLiveSessions()
}
function activateConnection(id:string,cwd:string){
 const previous=useWorkspace.getState()
 // 已退出但仍留有快照的前台连接（如 Pi 异常退出后用户在输入框里写了恢复草稿）也必须回存，
 // 否则切标签再切回来会把未发送草稿和已消掉的提示状态全部弄丢。
 if(previous.connectionId&&previous.connectionId!==id&&(connections.has(previous.connectionId)||snapshots.has(previous.connectionId)))snapshots.set(previous.connectionId,snapshot())
 projectActive.set(cwd,id)
 const saved=snapshots.get(id)??fresh()
 // 空快照 + 正在拉历史：保持骨架屏。否则切回这条连接的第一帧会是一个空
 // transcript，ChatPane 会把它当“新会话”渲染出首页——就是“闪一下首页”。
 // 首页/新会话的 keepTranscript 快照 loading 本来就是 false，不受影响；
 // 有正文的快照永远优先，旧的、没人再收的 loading 仍然收起来。
 const stillLoading = saved.transcript.messages.length === 0 && saved.transcript.loading
   && (saved.connection !== "online" || isLoadingConnection(id))
 useWorkspace.getState().set({...saved,cwd,connectionId:id,transcript:transcriptLoading(saved.transcript,stillLoading)})
 persistSession(cwd,saved.state?.sessionFile);syncLiveSessions()
 // 快照里的状态先喂给轮询缓存：MetricsSync 换到这条连接的 key 时，刚写进去的数据算新鲜，
 // 不会再立刻拉一次 get_state —— 紧接着的 refresh 本来就会拉。
 if(saved.state)queryClient.setQueryData(['pi','live-state',id],withPendingModel(saved.state,pendingModel(id)))
 // 切回来只补没同步过的：`ensureSessionModes` 按「会话文件 + 三个开关」比对，没变就是零往返。
 // 以前每次切标签都直接重发三条 `/gui-*`，每条都让扩展把整份工具表 JSON 发回来。
 if(saved.connection==='online')void Promise.all([refresh(id),ensureSessionModes(id)]).catch(error=>patch(id,{error:String(error)}))
}
/**
 * 正在启动的连接，按 id 去重。
 *
 * 同一个 id 再 `startConnection` 一次就是再 `pi_connect` 一次，而 Rust 侧的 `pi_connect`
 * 先 `stop_project(id)`：会把正在起的那个进程（以及它身上正在跑的会话）杀掉。标签页
 * 复活、`connect()` 的重连恢复、恢复路径的 `connect()` 都可能在一条连接还在 `connecting`
 * 时再叫一次，这里让后来者等前者。
 */
const startingConnections=new Map<string,{cwd:string;sessionPath?:string;task:Promise<void>}>()
async function startConnection(cwd:string,id:string,options?:{restoreLast?:boolean;sessionPath?:string;keepTranscript?:boolean;background?:boolean;signal?:AbortSignal}){
 if(options?.signal?.aborted)throw new DOMException("Aborted","AbortError")
 const starting=startingConnections.get(id)
 if(starting&&starting.cwd===cwd){
  const wanted=options?.sessionPath
  if(!wanted||sessionPathKey(wanted)===sessionPathKey(starting.sessionPath??''))return starting.task
  // 要的是另一个会话：等它连上，再在这条连接上切过去，而不是另起一个进程。
  await starting.task
  if(!connections.has(id))throw new Error('连接已关闭')
  if(sessionPathKey(current(id).state?.sessionFile??'')!==sessionPathKey(wanted)){
   try{await request({type:'switch_session',sessionPath:wanted},45000,id)}catch{patch(id,{notices:['会话无法读取，已打开新会话']})}
   await loadMessages(id,wanted)
  }
  return
 }
 const task=runStartConnection(cwd,id,options).finally(()=>{if(startingConnections.get(id)?.task===task)startingConnections.delete(id)})
 startingConnections.set(id,{cwd,sessionPath:options?.sessionPath,task})
 return task
}
/**
 * Pi 还没起来时用户选的模型（`deferModel`）：`get_state` 回来后先切过去，连接才放行——
 * 第一条消息用的就是用户选的那个，而不是 Pi 的默认模型。
 *
 * 失败不挡连接：回滚到 Pi 真实状态、记一条错误，照常在线。用户在等的这几秒里又选了别的
 * （那条走的是在线路径），这里就退场，不再碰他的选择。
 */
async function applyDeferredModel(id:string,live:RpcSessionState){
 const projKey=projectKey(id)
 const key=deferredModels.has(id)?id:deferredModels.has(projKey)?projKey:null
 if(!key)return
 const wanted=deferredModels.get(key)!
 deferredModels.delete(key)
 const ours=()=>sameModel(pendingModels.get(key),wanted)||sameModel(pendingModels.get(id),wanted)
 if(!ours())return
 let confirmed=live
 if(!sameModel(wanted,live.model)){
  try{
   await request({type:'set_model',provider:wanted.provider,modelId:wanted.id},30000,id)
   const next=await request<RpcSessionState>({type:'get_state'},30000,id)
   if(!sameModel(wanted,next.model))throw new Error('切换模型失败，请重试')
   confirmed=next
  }catch(error){
   if(ours()){pendingModels.delete(key);settleModel(id,live)}
   throw error
  }
 }
 if(!ours())return
 pendingModels.delete(key)
 settleModel(id,confirmed)
 // 和在线时选模型一样：Pi 确认了才写 settings.json，下一次冷启动就是它。
 void persistDefaultModel(wanted.provider,wanted.id).catch(report)
}
/**
 * Pi 还没起来时用户调好的 Effort 档位（`deferThinkingLevel`）：在模型切换与会话切换
 * 之后落到 Pi 上，保证发出的第一轮对话就用用户选好的档位。失败不挡连接。
 */
async function applyDeferredThinkingLevel(id:string,live:RpcSessionState){
 const projKey=projectKey(id)
 const key=deferredThinkingLevels.has(id)?id:deferredThinkingLevels.has(projKey)?projKey:null
 if(!key)return
 const wanted=deferredThinkingLevels.get(key)!
 deferredThinkingLevels.delete(key)
 const latest=current(id).state??live
 if(latest.thinkingLevel===wanted)return
 await request({type:'set_thinking_level',level:wanted},30000,id)
 const next=await request<RpcSessionState>({type:'get_state'},30000,id)
 patch(id,{state:next})
 queryClient.setQueryData(['pi','live-state',id],next)
}
async function runStartConnection(cwd:string,id:string,options?:{restoreLast?:boolean;sessionPath?:string;keepTranscript?:boolean;background?:boolean;isolateModes?:boolean;signal?:AbortSignal}){
 if(options?.signal?.aborted)throw new DOMException("Aborted","AbortError")
 const token=Symbol(id);connections.set(id,{token,cwd});if(!options?.background)projectActive.set(cwd,id)
 if(options?.isolateModes)isolatedModeConnections.add(id)
 const initialSessionPath = options?.sessionPath ?? (options?.restoreLast ? (persistedSessionFile(cwd) || undefined) : undefined)
 // 新会话没有任何历史消息要加载，绝不盖骨架屏；只有加载已有历史会话（或手机端重连）
 // 且没有命中缓存/keepTranscript 时才置 loading。
 const showLoading = options?.keepTranscript !== true && (mobileRuntime() || Boolean(initialSessionPath))
 patch(id,{connection:'connecting',error:null,transcript:transcriptLoading(current(id).transcript,showLoading)})
 if(mobileRuntime()){
  try{
   await attachRemoteConnection(id)
   if(connections.get(id)?.token!==token)return
   const state=await request<RpcSessionState>({type:'get_state'},45000,id)
   if(connections.get(id)?.token!==token)return
   patch(id,{state})
   await applyDeferredModel(id,state).catch(report)
   await applyDeferredThinkingLevel(id,state).catch(report)
   if(connections.get(id)?.token!==token)return
   patch(id,{connection:'online'})
   // 手机点的是列表里那条会话：连上之后还要真的切过去，否则屏幕上是这条连接
   // 上次那个会话，点位却落在另一个标题上。
   let switchedTo:string|undefined
   if(options?.sessionPath&&sessionPathKey(options.sessionPath)!==sessionPathKey(state.sessionFile??'')){
    try{await request({type:'switch_session',sessionPath:options.sessionPath},45000,id);switchedTo=options.sessionPath}
    catch{patch(id,{notices:['会话无法读取，已打开新会话']})}
   }
   // The transcript is the heaviest thing a connection carries, and failing to
   // fetch it must not take the connection down with it: the worker is attached
   // and still takes prompts, and re-entering the session retries the history.
   // Treating it as a failed connect is what turned one big `get_messages` into
   // 「连接失败」 and every later tap on the connection doing nothing.
   await loadMessages(id,switchedTo).catch(error=>patch(id,{error:String(error)}))
  }catch(error){
   if(connections.get(id)?.token!==token)return
   connections.delete(id)
   if(projectActive.get(cwd)===id)projectActive.delete(cwd)
   failPending(id,'连接失败');patch(id,{connection:'offline'});throw error
  }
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
  if (event.kind === 'exit') {
   flushEvents(id)
   const {transcript} = current(id)
   clearEvents(id)
   syncedModes.delete(id)
   isolatedRootConnections.delete(id)
   isolatedModeConnections.delete(id)
   pendingModels.delete(id)
   deferredModels.delete(id)
   deferredThinkingLevels.delete(id)
   connections.delete(id)
   transcriptOwners.delete(id)
   connectionHandoffs.delete(id)
   loadGenerations.delete(id)
   if (projectActive.get(cwd) === id) projectActive.delete(cwd)
   const detail = event.message ? `：${event.message}` : ''
   patch(id, {connection: 'offline', error: `Pi 进程已退出（${event.code ?? 'signal'}）${detail}`,
    transcript: {...transcript, running: false, submitted: false, compacting: false, phase: '就绪', turnStartedAt: null}})
   // patch publishes the final snapshot, including its sessionFile. Retire ownership afterwards.
   for (const [file, owner] of sessionOwners) if (owner === id) sessionOwners.delete(file)
   failPending(id, 'Pi 进程已退出')
  }
  if(event.kind==='protocol_error')patch(id,{error:event.message})
 }
 try{
  // 打开的会话已知路径：先读文件把它画出来（~2ms），不必等 pi 启动完再 serialize
  // 一遍。缓存会记下文件戳与条数，随后 loadMessages 对账后直接采用或静默对齐。
  const beforeEarly=current(id).transcript
  if(initialSessionPath&&(beforeEarly.loading||beforeEarly.messages.length===0)){
   const primedPath=initialSessionPath
   // 迟到的预取不能盖到别的会话上：大会话读盘可能慢于 pi_connect，若 switch_session 失败
   // 走了新会话（loadMessages 已把新会话放上来），这份旧会话的正文再 patch 上去就是
   // 「新会话里是旧会话的消息」，还会写进新会话的缓存。
   void primeProjection(primedPath).then(primed=>{
    if(!primed||connections.get(id)?.token!==token||transcriptOwners.has(id))return
    ownTranscript(id,primedPath,{pending:true})
    patch(id,{transcript:primed.transcript})
   }).catch(()=>undefined)
  }
  const launch = await invoke<{ defaultModel?: { provider: string; id: string } | null }>('pi_connect',{cwd,onEvent,connectionId:id,...(initialSessionPath?{sessionPath:initialSessionPath}:{})})
  const defaultModel = launch?.defaultModel
  if(options?.signal?.aborted){await invoke('pi_disconnect',{project:id}).catch(()=>{});throw new DOMException("Aborted","AbortError")}
  const state=await request<RpcSessionState>({type:'get_state'},45000,id)
  if(connections.get(id)?.token!==token)return
  const previousFile = !options?.sessionPath && options?.restoreLast ? (persistedSessionFile(cwd) || undefined) : undefined
  const wantedSessionPath = options?.sessionPath ?? previousFile
  const alreadyOnTarget = Boolean(wantedSessionPath && sessionPathKey(state.sessionFile ?? '') === sessionPathKey(wantedSessionPath))
  const targetSessionPath = wantedSessionPath && !alreadyOnTarget ? wantedSessionPath : undefined
  // 即将立刻 switch_session 到目标会话时，跳过把启动临时空会话 state 先写进快照：
  // 否则 `rpc-core` 会把预加载的目标正文判成 orphaned 并清成骨架屏，随后 switch_session 完再整屏重渲第二次。
  if(!targetSessionPath)patch(id,{state})
  const deferredKey = deferredModels.has(id) ? id : deferredModels.has(projectKey(id)) ? projectKey(id) : null
  const deferred = !options?.background && deferredKey !== null
  // 不把新会话的默认模型应用到从历史打开的会话。
  if (defaultModel && !deferred && !options?.sessionPath && !(options?.restoreLast && persistedSessionFile(cwd)) && !sameModel(defaultModel, state.model)) {
   // 扩展可能在 Pi 选择初始模型后才注册目录。此时 RPC 已经能选中默认模型。
   try {
    await request({ type: 'set_model', provider: defaultModel.provider, modelId: defaultModel.id }, 30_000, id)
    const confirmed = await request<RpcSessionState>({ type: 'get_state' }, 30_000, id)
    if (connections.get(id)?.token === token) patch(id, { state: confirmed })
   } catch {
    patch(id, { notices: [`默认模型不可用（${defaultModel.id}），已切换为其他模型`] })
   }
  }
  // 后台连接（收件箱问数之类）不消费用户的意图：它是给前台那条选的。
  if(deferred)await applyDeferredModel(id,state).catch(report)
  if(connections.get(id)?.token!==token)return
  // 模式同步不挡连接：发送前 `ensureSessionModes` 会再确认一次键，这里错了也会被纠正。
  // 频道隔离连接跳过全局模式同步，避免把宿主机键鼠（gui_task）、已登录浏览器或 `<iui>` 注入给外部群消息触发的会话。
  if(!options?.isolateModes)void ensureSessionModes(id).catch(()=>{})
  // switch_session 成功（或 --session 已直达目标会话）才有资格把路径当作投影预告：否则先画的会是别人的历史。
  let switchedTo:string|undefined=alreadyOnTarget?wantedSessionPath:undefined
  if(targetSessionPath){
   try{await request({type:'switch_session',sessionPath:targetSessionPath},45000,id);switchedTo=targetSessionPath}
   catch{patch(id,{notices:[options?.sessionPath?'会话无法读取，已打开新会话':'上次会话无法读取，已打开新会话']})}
  }
  if(!options?.background)await applyDeferredThinkingLevel(id,state).catch(report)
  if(connections.get(id)?.token!==token)return
  // 没发生 switch_session 时已有最新 state，直接传给 loadMessages 省一次 get_state（空新会话连 get_messages 一起省掉）。
  const knownState = !targetSessionPath ? (current(id).state ?? state) : undefined
  await loadMessages(id,switchedTo,knownState)
  if(connections.get(id)?.token!==token)return
  patch(id,{connection:'online'})
 }catch(error){
  if(connections.get(id)?.token!==token)return
  connections.delete(id);if(projectActive.get(cwd)===id)projectActive.delete(cwd);failPending(id,'连接失败');await invoke('pi_disconnect',{project:id}).catch(()=>{});patch(id,{connection:'offline',transcript:transcriptLoading(current(id).transcript,false)});throw error
 }
}
// A host lookup can finish after a newer project selection.
let remoteSelection = 0

export async function connectRemoteConnection(connection:{id:string;cwd:string},workspaceMode:WorkspaceMode='project',options?:{recovery?:boolean}){
 if(!mobileRuntime())throw new Error('远程 connection 只能在移动端使用')
 remoteSelection += 1
 const previous=useWorkspace.getState();if(previous.connectionId&&previous.connectionId!==connection.id)snapshots.set(previous.connectionId,snapshot())
 projectActive.set(connection.cwd,connection.id)
 const saved=snapshots.get(connection.id)??fresh()
 const keep=reconnectKeepsTranscript({recovery:options?.recovery===true,sameConnection:previous.connectionId===connection.id,hasMessages:saved.transcript.messages.length>0})
 // 快照里可能留着上一条连接没跑完的 loading；这里永远先把它收起来，要不要重新上
 // 骨架屏由 startConnection 按 keep 决定。
 useWorkspace.getState().set({...saved,runtimeTarget:'mobile',cwd:connection.cwd,workspaceMode,connectionId:connection.id,transcript:transcriptLoading(saved.transcript,false)})
 rememberScope(connection.cwd, workspaceMode)
 writeLocalState(REMOTE_CONNECTION_KEY,connection.id)
 // A cached online snapshot does not prove that the current WebSocket is
 // attached to this project. Always attach and rehydrate after switching or
 // reconnecting so events cannot keep flowing from a previously selected id.
 await startConnection(connection.cwd,connection.id,{keepTranscript:keep})
}
export async function setMultiAgentMode(enabled:boolean){
 const previous=useWorkspace.getState().multiAgentEnabled
 useWorkspace.getState().set({multiAgentEnabled:enabled});writeLocalState('pi-gui.multiAgentEnabled',String(enabled))
 if(useWorkspace.getState().connection!=='online')return
 try{await request(multiAgentModeCommand(enabled),30000)}
 catch(error){useWorkspace.getState().set({multiAgentEnabled:previous});writeLocalState('pi-gui.multiAgentEnabled',String(previous));throw error}
}
export async function setComputerUseMode(enabled:boolean){
 const previous=useWorkspace.getState().computerUseEnabled
 useWorkspace.getState().set({computerUseEnabled:enabled});writeLocalState('pi-gui.computerUseEnabled',String(enabled))
 if(useWorkspace.getState().connection!=='online')return
 try{await request(computerUseModeCommand(enabled),30000)}
 catch(error){useWorkspace.getState().set({computerUseEnabled:previous});writeLocalState('pi-gui.computerUseEnabled',String(previous));throw error}
}
/** 富回答模式：auto 按模型分级，on / off 强制；值先落本地，在线时立刻推给当前 Pi。 */
export async function setIntelligentUiMode(mode:IntelligentUiMode){
 const previous=useWorkspace.getState().intelligentUiMode
 useWorkspace.getState().set({intelligentUiMode:mode});writeLocalState('pi-gui.intelligentUiMode',mode)
 if(useWorkspace.getState().connection!=='online')return
 try{await syncIntelligentUiMode(activeTarget())}
 catch(error){useWorkspace.getState().set({intelligentUiMode:previous});writeLocalState('pi-gui.intelligentUiMode',previous);throw error}
}
export async function setBrowserUseMode(enabled:boolean){
 const previous=useWorkspace.getState().browserUseEnabled
 useWorkspace.getState().set({browserUseEnabled:enabled});writeLocalState('pi-gui.browserUseEnabled',String(enabled))
 if(useWorkspace.getState().connection!=='online')return
 try{await request(browserUseModeCommand(enabled),30000)}
 catch(error){useWorkspace.getState().set({browserUseEnabled:previous});writeLocalState('pi-gui.browserUseEnabled',String(previous));throw error}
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
  const selection = ++remoteSelection
  const previous = useWorkspace.getState()
  const connection=await resolveWorkspaceConnection(cwd)
  const latest = useWorkspace.getState()
  if (selection !== remoteSelection || latest.cwd !== previous.cwd || latest.connectionId !== previous.connectionId) return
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
 // 这条连接：项目路由上的那条。路由丢了（那条连接退出时顺带删掉的）就回到这个项目还活
 // 着的某一条 —— 优先持有「上次会话」的那条 —— 而不是起一个新进程去恢复同一个会话
 // 文件：两个 pi 写同一个 JSONL，`sessionOwners` 被新进程顶掉，之后点这个会话切到的
 // 就是没在跑的那一份。
 let id=projectActive.get(cwd)??cwd
 if(!connections.has(id)){
  const live=connectionsFor(cwd),lastFile=restoreLast?persistedSessionFile(cwd):'',lastKey=sessionPathKey(lastFile)
  id=(lastKey?live.find(candidate=>sessionPathKey(current(candidate).state?.sessionFile??'')===lastKey):undefined)??live[0]??cwd
 }
 const saved=snapshots.get(id)??fresh();useWorkspace.getState().set({...saved,cwd,workspaceMode,connectionId:id})
 if(connections.has(id))projectActive.set(cwd,id)
 rememberScope(cwd, workspaceMode)
 if(connections.has(id)&&saved.connection==='online'){
  try{await Promise.all([refresh(id),ensureSessionModes(id)]);if(workspaceMode==='project')await syncConfiguredProjectRoots(cwd,id);return}
  catch(error){
   // 只有连接真的没了才关它。`closeConnection` 会先 abort 正在跑的一轮：一次慢的 get_state、
   // 一次 `/gui-*` 超时，都不是把用户会话掐断的理由（`activateConnection` 对同样的失败也只记一条 error）。
   if(!projectDisconnected(error)){patch(id,{error:String(error)});return}
   await closeConnection(id,'项目连接已失效')
  }
 }else if(startingConnections.has(id)){
  // 这条连接正在起：再 startConnection 一次就是 pi_connect → stop_project，会把正在起的进程杀掉。等它。
  await startingConnections.get(id)!.task
  if(workspaceMode==='project')await syncConfiguredProjectRoots(cwd,id)
  return
 }
 await startConnection(cwd,id,{restoreLast})
 if(workspaceMode==='project')await syncConfiguredProjectRoots(cwd,id)
}
function rememberScope(cwd: string, mode: WorkspaceMode) {
 writeLocalState("pi-gui.cwd", cwd)
 writeLocalState("pi-gui.workspaceMode", mode)
 persistState("pi-gui.cwd", cwd)
 persistState("pi-gui.workspaceMode", mode)
}
/** 桌面 bootstrap：只确定当前范围，连接由壳层（`show(HOME_WORKSPACE_ID)`）立刻认领预热进程或拉起。 */
export function setDesktopScope(cwd:string,workspaceMode:WorkspaceMode){
 const path=normalizeProjectPath(cwd)
 rememberScope(path, workspaceMode)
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
 const projectKeyNorm=normalizeProjectPath(project)
 const liveIds=connectionsForProject(project)
 const ownedCwds=new Set<string>([projectKeyNorm])
 for(const id of liveIds){
  const meta=connections.get(id)
  if(meta?.cwd)ownedCwds.add(normalizeProjectPath(meta.cwd))
 }
 await Promise.all(liveIds.map(id=>closeConnection(id,'项目已移除')))
 for(const key of [...projectActive.keys()]){
  if(normalizeProjectPath(owningProject(key))===projectKeyNorm||ownedCwds.has(normalizeProjectPath(key)))projectActive.delete(key)
 }
 queryClient.removeQueries({predicate:query=>query.queryKey.some(part=>typeof part==='string'&&(ownedCwds.has(normalizeProjectPath(part))||normalizeProjectPath(owningProject(part))===projectKeyNorm))})
 const files=readSessionFiles()
 const nextFiles=Object.fromEntries(Object.entries(files).filter(([k])=>!ownedCwds.has(normalizeProjectPath(k))&&normalizeProjectPath(owningProject(k))!==projectKeyNorm))
 if(Object.keys(nextFiles).length!==Object.keys(files).length)writeSessionFiles(nextFiles)
 const currentCwd=useWorkspace.getState().cwd
 if(currentCwd&&(normalizeProjectPath(currentCwd)===projectKeyNorm||normalizeProjectPath(owningProject(currentCwd))===projectKeyNorm)){
  useWorkspace.getState().set({...fresh(),cwd:'',connectionId:''})
 }
}
export function hasWorkspaceConnection(id: string) { return Boolean(id) && connections.has(id) }
/** 某个会话文件当前挂在哪条活着的连接上（没有就返回空）。 */
export function connectionOwningSession(sessionPath: string): string {
 const owner = sessionOwners.get(sessionPathKey(sessionPath))
 return owner && connections.has(owner) ? owner : ""
}
export function workspaceConnectionIds() { return [...connections.keys()] }
/** Start a workspace's pi process without stealing the project's route.
 *  `background` keeps the new connection off the project route entirely: the
 *  Inbox Ask pane runs a session the workspace never asked for, and landing the
 *  workspace on it after closing the Inbox would swap the conversation the user
 *  was reading. */
export async function openWorkspaceConnection(cwd: string, id: string, options?: { sessionPath?: string; restoreLast?: boolean; keepTranscript?: boolean; background?: boolean; isolateModes?: boolean }, stillSelected?: () => boolean): Promise<string> {
 if (!mobileRuntime()) { await startConnection(cwd, id, options); return id }
 // 手机上的面板拿到的 id 通常是本地编的（`<cwd>#<uuid>`）：电脑端不认识它，
 // attach 只会得到「桌面连接不存在或已经关闭」。先问出电脑端那条真实连接，把
 // 脚手架（快照 / 项目路由 / 当前投影）都搬到它名下，再从它 attach。
 const connection = await resolveWorkspaceConnection(cwd)
 // The phone's socket subscribes to one host connection at a time. A late
 // lookup must not replace the subscription for the tab now on screen.
 if (stillSelected && !stillSelected()) return id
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
export type PiProcessStats = { id: string; pid: number; rssKb?: number }
/** 性能 HUD 用：每个活着的 pi 进程的 pid 和常驻内存（KB；拿不到就没有）。浏览器预览 / 手机返回空表。 */
export async function piProcessStats(): Promise<PiProcessStats[]> {
 if (!native || mobileRuntime()) return []
 try { return await invoke<PiProcessStats[]>('pi_process_stats') } catch { return [] }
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
/** Writes from a pane that is showing a background connection. `sessionFile` says which session a transcript in `value` belongs to (the shell paints a cached transcript before the process is up). */
export function patchConnectionSnapshot(id: string, value: Partial<Snapshot>, sessionFile?: string) { if (id) { if (sessionFile && value.transcript) ownTranscript(id, sessionFile, { pending: true }); patch(id, value) } }
export function primeConnectionSnapshot(id: string) { if (id && !snapshots.has(id)) snapshots.set(id, fresh()) }
