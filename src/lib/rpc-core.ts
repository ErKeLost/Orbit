import { owningProject } from "./worktree-projects";
import { QueryClient } from "@tanstack/react-query";
import { invoke } from "./native";
import type { RpcCommand, RpcResponse } from "@earendil-works/pi-coding-agent";
import { useWorkspace, type LiveSession, type Workspace } from "./store";
import { configuredProject, normalizeProjectPath, projectExtraRoots, sessionPathKey } from "./projects";
import { parseAgentSnapshot } from "./agents";
import { projectDisconnected } from "./runtime-error";
import { emptyTelemetry, observe } from "./telemetry";
import {
  emptyTranscript,
  hydrate,
  isQueuedPreview,
  reduceEvent,
  reduceEventBatch,
  sameModel,
  transcriptLoading,
  withPendingModel,
  type Event,
  type PendingModel,
  type PiMessage,
  type RpcSessionState,
  type Transcript,
  type UiRequest,
} from "./protocol";
import { sendRemotePiCommand } from "./remote-runtime";
import type { RemoteJson } from "./remote-protocol";
import { generateSpec } from "../features/iui/spec";
import { resolveIntelligentUi } from "../features/iui/models";
import { mobileRuntime } from "./runtime";
import { foregroundFlushDelay } from "./stream-cadence";
import { isStaleExtensionContextError } from "./extension-errors";
import { rememberModel } from "./last-model";
import { perfSpan } from "./perf-monitor";

export const queryClient=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false,staleTime:15000,gcTime:120000}}})

/**
 * The connection/transcript engine: the per-connection snapshot table, the
 * request pump, the event dispatcher and the transcript cache that the
 * connection and session modules are built on. It depends on nothing above it,
 * so the import graph stays acyclic (core ← connection ← session).
 */
export type Snapshot=Pick<Workspace,'transcript'|'telemetry'|'state'|'connection'|'error'|'draft'|'dialogs'|'notices'|'statuses'|'widgets'|'agents'>
type Pending={project:string;resolve:(value:unknown)=>void;reject:(error:Error)=>void;timeout:ReturnType<typeof setTimeout>}
const SESSION_FILES_KEY='pi-gui.sessionFiles.v1',LEGACY_SESSION_FILES_KEY=['pi-gui','sessionFiles'].join('.')
const pending=new Map<string,Pending>(),snapshots=new Map<string,Snapshot>(),connections=new Map<string,{token:symbol;cwd:string}>(),projectActive=new Map<string,string>(),sessionOwners=new Map<string,string>(),eventQueues=new Map<string,Event[]>()
const sessionMetadataPending=new Set<string>()
const reconnectingProjects=new Map<string,Promise<void>>()
/** 正在拉历史消息的连接（计数：被取代的旧装载和新装载会短暂同时在飞）。切回这种连接时不能把骨架屏收掉，否则会先闪一下空首页。 */
const loadingConnections=new Map<string,number>()
/**
 * 这条连接上的 transcript 是哪个会话文件的。
 *
 * 按连接 id 记，不按会话文件：同一条连接（pi 进程）换会话是原地做的，而装载、预取、
 * `switch_session` 的响应各走各的异步。有了这份归属，`patch` 才分得清「屏幕上这份
 * 消息」该不该算在 `state.sessionFile` 头上：pi 已经换到另一个会话、新会话的历史还没
 * 放上来时，旧消息既不能继续挂着，也不能写进新会话的 transcript 缓存。
 *
 * - `sessionFile`：这份 transcript 的来源会话；
 * - `pending`：它是先于 `switch_session` 画上去的预告（缓存正文 / 文件投影），pi 的
 *   状态还没跟上；状态一落到同一个会话上就算确认，落到第三个会话上就作废。
 */
export type TranscriptOwner={sessionFile:string;pending:boolean}
const transcriptOwners=new Map<string,TranscriptOwner>()
/** 登记一条连接上的 transcript 属于哪个会话。装载、预取、切换前的缓存正文都从这里进。 */
export function ownTranscript(id:string,sessionFile:string|undefined,options?:{pending?:boolean}){
 if(!sessionFile){transcriptOwners.delete(id);return}
 const existing=transcriptOwners.get(id)
 if(existing&&sessionPathKey(existing.sessionFile)===sessionPathKey(sessionFile)&&existing.pending===(options?.pending??false))return
 transcriptOwners.set(id,{sessionFile,pending:options?.pending??false})
}
export function transcriptOwner(id:string){return transcriptOwners.get(id)}
/**
 * 正在做会话替换（new/switch/clone/fork）的连接。
 *
 * 替换期间那条会话的扩展上下文马上就要作废：这几十毫秒里再发 `/gui-*` 命令，
 * 它们要么落在旧会话上被作废（pi 抛 stale ctx），要么在新会话还没就绪时白跑一次。
 * 周期性/自动发起的扩展调用（会话元数据、运行指标轮询）先让开，替换完成后自然会
 * 再发一遍。
 */
const replacingSessions=new Set<string>()
export function beginSessionReplacement(id:string){replacingSessions.add(id)}
export function endSessionReplacement(id:string){replacingSessions.delete(id)}
export function isSessionReplacing(id:string){return replacingSessions.has(id)}
/**
 * 正在把「屏幕」交给另一条连接的连接（`changeSessionOnce` 的 swap：旧连接还在跑，新连接
 * 起进程期间投影已经改绑到新连接上）。这段时间它没有标签页持有，但不是孤儿：对账不能
 * 把它收养成别的标签页，否则新进程起不来时投影还不回它。结束时发 `orbit-connection-handoff`，
 * 壳层据此再对账一次。
 */
const connectionHandoffs=new Set<string>()
export function beginConnectionHandoff(id:string){connectionHandoffs.add(id)}
export function endConnectionHandoff(id:string){
 if(!connectionHandoffs.delete(id))return
 if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('orbit-connection-handoff',{detail:{connectionId:id}}))
}
export function isConnectionHandoff(id:string){return connectionHandoffs.has(id)}
/**
 * 正在关闭的连接（`closeConnection` 从发起到收尾）。会话还在跑时它要先 `clear_queue` + `abort`，
 * 最长 90s，这期间连接仍然「活着」：要知道这个会话的调用方（复活休眠标签页、重新打开同一个
 * 会话）必须等它关完 —— 现在再起一个进程写同一个会话文件，就是一个文件两个写者。
 */
const closingConnections=new Map<string,Promise<void>>()
export function isClosingConnection(id:string){return closingConnections.has(id)}
export function whenConnectionClosed(id:string){return closingConnections.get(id)}
/** 已要求、待 Pi 确认的模型切换（见 `protocol/transcript.ts` 的 `withPendingModel`）。 */
const pendingModels=new Map<string,PendingModel>()
/**
 * 意图挂在「项目」上，不挂在 connection 上。
 *
 * 切换 provider 会 `disconnect` + `connect`，连接 id 可能变（一个项目也可以有几条
 * 并行连接），但用户要的是「这个项目用 Tare」——所以按 cwd 记，重连之后仍然算数。
 * 传 connection id 时解析成它自己的 cwd。
 */
function projectKey(target:string){return connections.get(target)?.cwd??target}
/**
 * 已连接时按连接 id 隔离，避免同项目两个并行会话标签的 pendingModel 互相篡改；
 * 冷启动尚未登记连接（调用方手里只有裸项目路径）时落到项目路径作为初始种子。
 */
function modelIntentKey(target:string){return connections.has(target)?target:projectKey(target)}
function lookupPendingModel(target:string){
 const key=modelIntentKey(target)
 return pendingModels.get(key)??(key!==projectKey(target)?pendingModels.get(projectKey(target)):undefined)
}
/**
 * 用户已经在界面上选定的模型：立刻贴到 store 和轮询缓存上，之后 Pi 的确认只是
 * 补齐细节。重连（停掉 Pi、重新起进程、恢复会话）要好几秒，不能让用户在这几秒里
 * 看着上一个 provider —— 也不能在切回会话时从轮询缓存里把旧模型翻出来。
 */
export function expectModel(target:string,model:PendingModel){
 const key=modelIntentKey(target),id=route(target)
 pendingModels.set(key,model)
 const state=current(id).state
 if(state)patch(id,{state})
 queryClient.setQueryData(['pi','live-state',id],current(id).state??undefined)
}
/**
 * 撤下意图，并把一份权威状态写进 store 和轮询缓存。
 *
 * 两条路：Pi 确认了新模型（`get_state` 就是它），或者用户放弃/失败要回滚到
 * 切换前的那份。不传状态就只撤意图，不动已写入的状态。
 */
export function settleModel(target:string,state?:RpcSessionState){
 const key=modelIntentKey(target),projKey=projectKey(target),id=route(target)
 pendingModels.delete(key)
 if(key!==projKey&&!deferredModels.has(projKey))pendingModels.delete(projKey)
 const next=state??current(id).state
 if(!next)return
 patch(id,{state:next})
 queryClient.setQueryData(['pi','live-state',id],next)
}
/** 待确认的模型（轮询结果写进 store 前也要盖一次）。 */
export function pendingModel(target:string){return lookupPendingModel(target)}
/**
 * Pi 还没起来时选的模型：未登记连接时按项目记种子，已登记连接时按连接 id 隔离；
 * 等那条连接在线后由 `applyDeferredModel` 推给 Pi（rpc-connection）。
 */
const deferredModels=new Map<string,PendingModel>()
export function deferModel(target:string,model:PendingModel){
 deferredModels.set(modelIntentKey(target),model)
 expectModel(target,model)
}
/**
 * Pi 还没起来时用户调好的 Effort 档位：与 `deferModel` 同理，连接上线（且如有
 * 延迟模型切换则在切换之后）由 `applyDeferredThinkingLevel` 推给 Pi，保证第一轮生效。
 */
const deferredThinkingLevels=new Map<string,NonNullable<RpcSessionState['thinkingLevel']>>()
export function deferThinkingLevel(target:string,level:NonNullable<RpcSessionState['thinkingLevel']>){
 deferredThinkingLevels.set(modelIntentKey(target),level)
}
export function pendingThinkingLevel(target:string){
 const key=modelIntentKey(target),projKey=projectKey(target)
 return deferredThinkingLevels.get(key)??(key!==projKey?deferredThinkingLevels.get(projKey):undefined)
}
export function clearDeferredThinkingLevel(target:string){
 const key=modelIntentKey(target),projKey=projectKey(target)
 deferredThinkingLevels.delete(key)
 if(key!==projKey)deferredThinkingLevels.delete(projKey)
}
const REMOTE_CONNECTION_KEY='orbit.remote.connection.v1'
const fresh=():Snapshot=>({transcript:emptyTranscript(),telemetry:emptyTelemetry(),state:null,connection:'offline',error:null,draft:'',dialogs:[],notices:[],statuses:{},widgets:{},agents:null})
function snapshot():Snapshot{const s=useWorkspace.getState();return {transcript:s.transcript,telemetry:s.telemetry,state:s.state,connection:s.connection,error:s.error,draft:s.draft,dialogs:s.dialogs,notices:s.notices,statuses:s.statuses,widgets:s.widgets,agents:s.agents}}
/**
 * The connection a call acts on when the caller does not say: the one the shell
 * is projecting. Never the bare project path — a project can have many live
 * connections (one per session), and "the project" is not a session.
 */
function activeTarget(){const s=useWorkspace.getState();return s.connectionId||s.cwd}
/**
 * A connection id resolves to itself; only a bare project path goes through the project route.
 *
 * 路由丢了（那条连接退出时顺带删掉的）也不能把裸路径交给 Rust：`bridge.rs` 的 `worker_key`
 * 会把它解析成该项目**任意**一个 worker（HashMap 顺序），TS 和 Rust 对「这个项目现在指哪条
 * 连接」的理解就对不上。这里按确定的规则选：持有该项目上次会话的那条，没有就最早开的那条。
 */
function route(target=activeTarget()){
 if(connections.has(target))return target
 const routed=projectActive.get(target)
 if(routed)return routed
 const live=connectionsFor(target)
 if(!live.length)return target
 const lastFile=persistedSessionFile(target),lastKey=sessionPathKey(lastFile)
 return (lastKey?live.find(id=>sessionPathKey(current(id).state?.sessionFile??'')===lastKey):undefined)??live[0]
}
function connectionsFor(cwd:string){const key=normalizeProjectPath(cwd);return [...connections.entries()].flatMap(([id,meta])=>normalizeProjectPath(meta.cwd)===key?[id]:[])}
function connectionsForProject(project:string){const key=normalizeProjectPath(project);return [...connections.entries()].flatMap(([id,meta])=>normalizeProjectPath(meta.cwd)===key||normalizeProjectPath(owningProject(meta.cwd))===key?[id]:[])}
/**
 * 项目 → 上次打开的会话文件。解析一次后留在内存里：`route()` 对裸项目路径的每次请求都会读它，
 * 原来每次都要 `JSON.parse` 一遍整张表。写走 `writeSessionFiles`，缓存和磁盘始终一致。
 *
 * localStorage 满了或被禁用时 `setItem` 会抛：这张表只是加速缓存（见 ARCHITECTURE.md「缓存只是加速，
 * 不是数据」），而它是在 `refresh()` 里写的——抛出去会让每次装载会话都以一条红条收场。
 */
let sessionFilesCache: Record<string, string> | null = null
function readSessionFiles(): Record<string, string> {
 if (sessionFilesCache) return sessionFilesCache
 let parsed: unknown = {}
 try { parsed = JSON.parse(localStorage.getItem(SESSION_FILES_KEY) ?? localStorage.getItem(LEGACY_SESSION_FILES_KEY) ?? '{}') } catch { /* 损坏的表当作空表。 */ }
 sessionFilesCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {}
 return sessionFilesCache
}
function writeSessionFiles(files: Record<string, string>) {
 sessionFilesCache = files
 try { localStorage.setItem(SESSION_FILES_KEY, JSON.stringify(files)) } catch { /* 存储不可用：内存里的那一份照常生效。 */ }
}
function persistSession(cwd: string, sessionFile?: string) {
 if (!sessionFile) return
 const key = normalizeProjectPath(cwd)
 const files = readSessionFiles()
 if (files[key] === sessionFile) return
 files[key] = sessionFile
 if (cwd !== key) delete files[cwd]
 writeSessionFiles(files)
}
export function forgetPersistedSession(sessionPath: string) {
 const target = sessionPathKey(sessionPath)
 const files = readSessionFiles()
 const remaining = Object.fromEntries(Object.entries(files).filter(([, path]) => sessionPathKey(path) !== target))
 if (Object.keys(remaining).length !== Object.keys(files).length) writeSessionFiles(remaining)
}
function current(id:string):Snapshot{return useWorkspace.getState().connectionId===id?snapshot():snapshots.get(id)??fresh()}
/**
 * 屏幕上这份 transcript 能不能算作 `sessionFile` 这个会话的（缓存回写用）。
 *
 * 从没登记过（启动后只靠事件长出来的新会话）→ 不知情，按原样；登记的就是它 → 是；
 * 登记的是别的会话 → 不是，哪怕是先于切换画上去的预告。
 */
function transcriptMatchesSession(id:string,sessionFile:string|undefined){
 const owner=transcriptOwners.get(id)
 return !owner||(sessionFile!==undefined&&sessionPathKey(owner.sessionFile)===sessionPathKey(sessionFile))
}
// 按 messages 数组引用缓存：流式里每个 patch 都会比较前后标题，原来每次都从头扫消息；
// messages 引用没变（多数 patch 只改 phase/tools/telemetry）时直接复用上次结果。
const titleCache=new WeakMap<object,string>()
export function firstUserTitle(transcript:Workspace['transcript']){
 const cached=titleCache.get(transcript.messages)
 if(cached!==undefined)return cached
 const title=scanFirstUserTitle(transcript)
 titleCache.set(transcript.messages,title)
 return title
}
function scanFirstUserTitle(transcript:Workspace['transcript']){
 for(const item of transcript.messages){
  if(item.message.role!=='user')continue
  const content=item.message.content
  if(typeof content==='string'&&content.trim())return content.trim().slice(0,80)
  if(Array.isArray(content)){
   const text=content.flatMap(part=>part.type==='text'&&part.text?[part.text]:[]).join('').trim()
   if(text)return text.slice(0,80)
  }
 }
 return ''
}
function sameLiveSessions(a:LiveSession[],b:LiveSession[]){return a.length===b.length&&a.every((item,index)=>item.path===b[index]?.path&&item.cwd===b[index]?.cwd&&item.title===b[index]?.title&&item.running===b[index]?.running&&item.needsInput===b[index]?.needsInput&&item.connectionId===b[index]?.connectionId)}
function syncLiveSessions(){
 const items:LiveSession[]=[],seen=new Set<string>()
 const previousByPath = new Map(useWorkspace.getState().liveSessions.map(item => [sessionPathKey(item.path), item]))
 for(const id of connections.keys()){
  const snap=current(id),path=snap.state?.sessionFile,cwd=connections.get(id)!.cwd
  const pathKey=path?sessionPathKey(path):''
  if(!path||seen.has(pathKey))continue
  // 历史正在装：这一瞬 transcript 可能是空的（同一条连接换到了另一个会话、或重连后同一个会话
  // 还没装回来），但会话并没停。上一瞬就在列表里的，标题和「在跑」先沿用上一次的，否则每次切会话
  // 都会在列表里闪一下「新会话」或丢一轮转圈，还多触发一轮 liveSessions 变化 → 对账 effect。
  const previous = previousByPath.get(pathKey)
  const loading = snap.transcript.loading && snap.transcript.messages.length === 0
  const keep = loading && Boolean(previous)
  const running=snap.transcript.running||snap.transcript.compacting||(keep&&previous!.running===true),needsInput=snap.dialogs.length>0
  if(!running&&!needsInput&&!keep&&!snap.transcript.messages.some(item=>item.message.role==='user'))continue
  // 改过名的会话用 Pi 记下的名字：只用第一条用户消息的话，重命名在项目栏的「会话」
  // 区块和标签页里都不会生效（两边读的都不是同一处）。
  const renamed=typeof snap.state?.sessionName==='string'?snap.state.sessionName.trim():''
  const firstUser = snap.transcript.messages.find(item => item.message.role === 'user')?.message
  const timestamp = firstUser?.timestamp
  const modified = previous?.modified ?? new Date(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now()).toISOString()
  const cachedTitle = loading ? firstUserTitle(transcriptCache.get(pathKey)?.transcript ?? emptyTranscript()) : ''
  const title=renamed||(loading?(previous?.title||cachedTitle):firstUserTitle(snap.transcript))||'新会话'
  seen.add(pathKey);items.push({path,cwd,connectionId:id,title,running,needsInput,modified})
 }
 if(!sameLiveSessions(useWorkspace.getState().liveSessions,items))useWorkspace.getState().set({liveSessions:items})
}
export function invalidateCheckoutSessions(cwd: string) {
 const project = owningProject(cwd)
 const checkout = queryClient.invalidateQueries({queryKey:['pi','sessions',cwd]})
 if(project === cwd) return checkout
 return Promise.all([checkout, queryClient.invalidateQueries({queryKey:['pi','sessions',project]})])
}
function invalidateSessionList(id:string){
 const cwd=connections.get(id)?.cwd??useWorkspace.getState().cwd
 if(cwd)void invalidateCheckoutSessions(cwd)
}
async function ensureSessionMetadata(id:string){
 if(sessionMetadataPending.has(id))return
 // 会话正在换：标题属于旧会话，替换完成后新会话那边会再跑一次。
 if(isSessionReplacing(id))return
 sessionMetadataPending.add(id)
 try{
  // 这条进程有没有 `/gui-session-meta` 只问一次：命令表在进程存活期间不会变，而每轮结束都会走到这里。
  if(!metadataCapable.has(id)){
   const commands=await request<{commands:{name:string}[]}>({type:'get_commands'},30000,id)
   if(!commands.commands.some(command=>command.name==='gui-session-meta'))return
   metadataCapable.add(id)
  }
  await request({type:'prompt',message:'/gui-session-meta'},60000,id)
  await refresh(id);invalidateSessionList(id)
 }catch{/* Metadata is optional; the default title and icon remain usable. */}
 finally{sessionMetadataPending.delete(id)}
}
const metadataCapable=new Set<string>()
const snapshotListeners=new Map<string,Set<()=>void>>()
export type SessionEvent = { connectionId:string; sessionFile:string; sequence:number; observedAt:number; event:Event }
const sessionEventListeners=new Map<string,Set<(event:SessionEvent)=>void>>()
const sessionEventSequences=new Map<string,number>()
/** Ordered source events, before rendering/burst coalescing. Observers cannot mutate the RPC stream. */
export function subscribeSessionEvents(id:string,listener:(event:SessionEvent)=>void){
 let listeners=sessionEventListeners.get(id)
 if(!listeners){listeners=new Set();sessionEventListeners.set(id,listeners)}
 listeners.add(listener)
 return ()=>{listeners.delete(listener);if(!listeners.size){sessionEventListeners.delete(id);sessionEventSequences.delete(id)}}
}
function notifySnapshot(id:string){const set=snapshotListeners.get(id);if(!set)return;for(const listener of[...set])listener()}
function patch(id:string,value:Partial<Snapshot>){
 // 用户刚点了切换、Pi 还没确认的模型优先：重连期间回来的 `get_state` 是重启后的
 // 旧模型，直接写进 store 会把刚选好的那个顶回旧值（“等了十秒自己变”）。
 const pending=lookupPendingModel(id)
 const requested=pending&&value.state?{...value,state:withPendingModel(value.state,pending)}:value
 // 兜底：`/gui-*` 命令在会话替换后回来时，pi 抛的是一句给扩展作者看的英文。
 // 走到这里的错误已经不再是用户的故障，别让它变成会话级红条（transcript 里的
 // `extension_error` 事件另外在 reduceEvent 里挡掉）。
 const previous=current(id)
 const staleError=requested.error!==null&&requested.error!==undefined&&isStaleExtensionContextError(requested.error)
 let resolved=staleError?{...requested,error:previous.error}:requested
 // pi 换到了另一个会话（`get_state` 回来的 sessionFile 变了），而新会话的历史还没放上来：
 // 留在屏幕上的旧消息是上一个会话的，既不能挂着冒充新会话，也不能写进新会话的缓存。
 // 换成骨架屏，等装载把新会话放上来；这份归属随之作废。
 const owner=transcriptOwners.get(id)
 const resolvedKey=resolved.state?.sessionFile?sessionPathKey(resolved.state.sessionFile):''
 const previousKey=previous.state?.sessionFile?sessionPathKey(previous.state.sessionFile):''
 const ownerKey=owner?sessionPathKey(owner.sessionFile):''
 const orphaned=Boolean(owner&&resolvedKey&&ownerKey!==resolvedKey&&!(owner.pending&&previousKey===resolvedKey))
 if(orphaned){
  // 排在队列里还没提交的 message_update / tool_execution_* 是上一个会话的：换会话这一刻一起丢掉，
  // 别让它们落到新会话的空 transcript 上（tool_execution_update 会凭空建出一条工具记录）。
  clearEvents(id)
  resolved={...resolved,transcript:transcriptLoading(emptyTranscript(),true)}
  transcriptOwners.delete(id)
 }else if(owner&&owner.pending&&ownerKey===resolvedKey)owner.pending=false
 let changed=orphaned
 if(!changed){
  for(const key of Object.keys(resolved) as (keyof Snapshot)[]){
   if(!Object.is(previous[key],resolved[key])){changed=true;break}
  }
 }
 if(!changed)return
 const next={...previous,...resolved}
 const nextKey=next.state?.sessionFile?sessionPathKey(next.state.sessionFile):''
 if(previousKey&&previousKey!==nextKey&&sessionOwners.get(previousKey)===id)sessionOwners.delete(previousKey)
 snapshots.set(id,next);if(nextKey)sessionOwners.set(nextKey,id)
 if(useWorkspace.getState().connectionId===id){
  useWorkspace.getState().set(resolved)
  // 前台这份 Pi 确认过的模型记下来（见 `last-model.ts`）：下一次冷启动 Pi 还没起来时，
  // composer 先画它。用户刚点、Pi 还没确认的切换不算——`settleModel` 落地时自然会再经过这里。
  if(resolved.state?.model&&!pending)rememberModel(resolved.state)
 }
 notifySnapshot(id)
 // 缓存跟着实时 transcript 走；一旦有新事件，文件戳就不再代表它，标脏。
 const cachedPath=next.state?.sessionFile,cachedEntry=cachedPath?transcriptCache.get(sessionPathKey(cachedPath)):undefined
 // 只有这份 transcript 确实属于 cachedPath 这个会话时才跟着它走：切换前先画上的新会话
 // 缓存（状态还在旧会话上）、刚被作废的孤儿，都不能写进另一个会话的条目。
 if(cachedEntry&&!orphaned&&transcriptMatchesSession(id,cachedPath)&&resolved.transcript&&resolved.transcript!==cachedEntry.transcript&&resolved.transcript!==previous.transcript){cachedEntry.transcript=resolved.transcript;cachedEntry.dirty=true}
 // Live updates can be previewed, but only a fresh disk projection can certify them
 // for reuse across workers. A settle can finalize a different leaf of equal length.
 const activityChanged=previous.transcript.running!==next.transcript.running||previous.transcript.compacting!==next.transcript.compacting||previousKey!==nextKey||previous.state?.sessionName!==next.state?.sessionName||previous.dialogs.length!==next.dialogs.length||firstUserTitle(previous.transcript)!==firstUserTitle(next.transcript)
 if(activityChanged)syncLiveSessions()
 // 会话级生命周期事件：每条连接各自发，后台会话和前台会话一视同仁（通知、自动化回写、检查点都挂在这上面）。
 const sessionFile=next.state?.sessionFile,cwd=connections.get(id)?.cwd
 if(previous.transcript.running&&!next.transcript.running&&sessionFile&&cwd)window.dispatchEvent(new CustomEvent('orbit-turn-settled',{detail:{cwd,sessionFile,connectionId:id,title:firstUserTitle(next.transcript),error:next.transcript.error??null,aborted:next.transcript.aborted}}))
 if(next.dialogs.length>previous.dialogs.length&&cwd)window.dispatchEvent(new CustomEvent('orbit-session-needs-input',{detail:{cwd,sessionFile:sessionFile??'',connectionId:id,title:firstUserTitle(next.transcript)}}))
 if(previousKey!==nextKey&&next.state?.sessionFile)invalidateSessionList(id)
}
/** A UI-side transcript event (optimistic preview, settle) for one connection, not the shell's projection. */
export function applyLocalEvent(id:string,event:Event){const s=current(id);patch(id,{transcript:reduceEvent(s.transcript,event),telemetry:observe(s.telemetry,event)})}
function failPending(project:string,message:string){for(const [id,p]of pending){if(p.project!==project)continue;clearTimeout(p.timeout);p.reject(new Error(message));pending.delete(id)}}
export function suspendRemoteConnection(message='电脑连接已断开，正在重连'){
 if(!mobileRuntime())return
 const ids=new Set([...connections.keys(),useWorkspace.getState().connectionId].filter(Boolean))
 for(const id of ids){clearEvents(id);failPending(id,message);patch(id,{connection:'connecting',error:null})}
 queryClient.cancelQueries()
}
type InternalDialogHandler = (connectionId: string, request: UiRequest) => boolean | void
const internalDialogHandlers = new Set<InternalDialogHandler>()

/**
 * 拦截 Orbit 内部受控扩展 UI 请求（例如钉钉运行中会话调用 `dingtalk_reply` 发来的
 * `orbit:dingtalk-reply`），由宿主直接异步回执，绝不弹到用户输入框，也不会被频道起草误判为提问。
 */
export function registerInternalDialogHandler(handler: InternalDialogHandler): () => void {
 internalDialogHandlers.add(handler)
 return () => { internalDialogHandlers.delete(handler) }
}

function applyEvent(event:Event,project:string){
 if(event.type==='response'){
  const response=event as unknown as RpcResponse;if(!response.id)return;const p=pending.get(response.id)
  if(!p){
   if(response.success&&['new_session','switch_session'].includes(String(response.command)))void loadMessages(project).catch(error=>patch(project,{error:String(error)}))
   return
  }
  clearTimeout(p.timeout);pending.delete(response.id);if(response.success)p.resolve('data'in response?response.data:undefined);else p.reject(new Error(response.error));return
 }
 const s=current(project)
 if(event.type==='extension_ui_request'){
  const request=event as unknown as UiRequest
  if(['select','confirm','input','editor'].includes(request.method)){
   for(const handler of internalDialogHandlers){
    try{ if(handler(project,request)===true)return }catch(error){ console.warn('[rpc] internal dialog handler failed',error) }
   }
   patch(project,{dialogs:[...s.dialogs,request]})
  }
  else if(request.method==='notify')patch(project,{notices:[...s.notices,request.message].slice(-5)})
  else if(request.method==='set_editor_text')patch(project,{draft:request.text})
  else if(request.method==='setStatus'){
   if(request.statusKey==='gui-agents'){
    const statuses={...s.statuses};delete statuses['gui-agents']
    const text=request.statusText??'',agents=parseAgentSnapshot(text)
    patch(project,{statuses,...(!text?{agents:null}:agents?{agents}:{})})
   }else patch(project,{statuses:{...s.statuses,[request.statusKey]:request.statusText??''}})
  }
  else if(request.method==='setWidget')patch(project,{widgets:{...s.widgets,[request.widgetKey]:request.widgetLines??[]}})
  else if(request.method==='setTitle'&&useWorkspace.getState().connectionId===project)document.title=request.title
  return
 }
 if(event.type==='entry_appended'&&event.entry&&typeof event.entry==='object'){
  const entry=event.entry as {type?:string;kind?:string;usage?:{cost?:{total?:number}}}
  const cost=entry.usage?.cost?.total
  if(entry.type==='usage'&&entry.kind==='cache_warm'&&typeof cost==='number'&&Number.isFinite(cost)){
   try {
    if(JSON.parse(s.statuses['gui-capabilities']??'{}').settings?.notices?.cacheWarming===true){
     patch(project,{notices:[...s.notices,`缓存预热费用 $${cost.toFixed(4)}`].slice(-5)})
    }
   } catch { /* Capability snapshots from older runtimes may be absent. */ }
  }
 }
 patch(project,{transcript:reduceEvent(s.transcript,event),telemetry:observe(s.telemetry,event)})
 if(['compaction_end','message_end','agent_settled'].includes(event.type))void queryClient.invalidateQueries({queryKey:['pi','live-stats',project]})
 if(event.type==='agent_settled'){
  if(s.state?.sessionFile)void queryClient.invalidateQueries({queryKey:['pi','turn-durations',s.state.sessionFile]})
  void refresh(project).then(()=>ensureSessionMetadata(project)).catch(error=>patch(project,{error:String(error)}))
 }
}
const burstEvents=new Set(['message_update','tool_execution_update'])
// Orbit's harness cadence (app/model/harnessFlush.ts): the visible
// connection flushes once per animation frame; hidden connections and a
// backgrounded window advance on a slower 100ms timer so background streams
// never drive the whole UI at display refresh rate.
const BACKGROUND_FLUSH_MS=100
type FlushHandle={kind:'raf'|'timeout';id:number}
const flushHandles=new Map<string,FlushHandle>()
function cancelFlush(project:string){
 const handle=flushHandles.get(project);if(!handle)return
 if(handle.kind==='raf')cancelAnimationFrame(handle.id);else clearTimeout(handle.id)
 flushHandles.delete(project)
}
function messageChars(message:PiMessage|undefined){
 if(!message)return 0
 if(typeof message.content==='string')return message.content.length
 if(!Array.isArray(message.content))return 0
 let total=0
 for(const part of message.content)if(typeof part.text==='string')total+=part.text.length
 return total
}
function activeChars(project:string){
 const transcript=current(project).transcript
 const active=transcript.messages[transcript.active]??transcript.messages.at(-1)
 return messageChars(active?.message)
}
function scheduleFlush(project:string){
 if(flushHandles.has(project))return
 const run=()=>{flushHandles.delete(project);flushEvents(project)}
 const foreground=typeof document!=='undefined'&&!document.hidden&&useWorkspace.getState().connectionId===project&&typeof requestAnimationFrame==='function'
 const slow=foreground?foregroundFlushDelay(activeChars(project)):BACKGROUND_FLUSH_MS
 flushHandles.set(project,slow===null?{kind:'raf',id:requestAnimationFrame(run)}:{kind:'timeout',id:setTimeout(run,slow) as unknown as number})
}
function flushEvents(project:string){
 cancelFlush(project)
 const queue=eventQueues.get(project);if(!queue?.length)return;eventQueues.delete(project)
 // Keep one store commit per frame. Consecutive text deltas also share one copy of the transcript.
 const s=current(project)
 const transcript=reduceEventBatch(s.transcript,queue)
 const telemetry=queue.reduce((current,event)=>observe(current,event),s.telemetry)
 if(transcript!==s.transcript||telemetry!==s.telemetry)patch(project,{transcript,telemetry})
}
function clearEvents(project:string){cancelFlush(project);eventQueues.delete(project)}
function dispatch(event:Event,project:string){
 const listeners=sessionEventListeners.get(project)
 if(listeners?.size){
  const sequence=(sessionEventSequences.get(project)??0)+1;sessionEventSequences.set(project,sequence)
  const observed={connectionId:project,sessionFile:current(project).state?.sessionFile??'',sequence,observedAt:Date.now(),event}
  for(const listener of [...listeners]){try{listener(observed)}catch(error){console.error('Session observer failed',error)}}
 }
 // Anything a user may act on (approvals, dialogs, lifecycle) lands at once,
 // after delivering the output that preceded it so ordering is preserved.
 if(!burstEvents.has(event.type)){flushEvents(project);applyEvent(event,project);return}
 const queue=eventQueues.get(project)??[];queue.push(event);eventQueues.set(project,queue)
 scheduleFlush(project)
}
/** Tab activation catches the visible connection up without waiting a frame. */
export function flushForegroundEvents(){const id=useWorkspace.getState().connectionId;if(id)flushEvents(id)}
export function dispatchRemoteEvent(project:string,payload:unknown){
 if(!project||typeof payload!=='object'||payload===null||typeof (payload as {type?:unknown}).type!=='string')return
 dispatch(payload as Event,project)
}
function asRemoteCommand(command:Record<string,unknown>){return command as unknown as Record<string,RemoteJson>}
function sendCommand(project:string,command:Record<string,unknown>){
 return mobileRuntime()?sendRemotePiCommand(project,asRemoteCommand(command)):invoke('pi_send',{project,command})
}
export function request<T=unknown>(command:RpcCommand,timeoutMs=30000,target=activeTarget()):Promise<T>{
 const id=crypto.randomUUID(),project=route(target)
 return new Promise<T>((resolve,reject)=>{
  const timeout=setTimeout(()=>{pending.delete(id);reject(new Error(`Pi ${command.type} 响应超时`))},timeoutMs)
  pending.set(id,{project,resolve:value=>resolve(value as T),reject,timeout})
  void sendCommand(project,{...command,id}).catch(error=>{clearTimeout(timeout);pending.delete(id);reject(new Error(String(error)))})
 })
}
export function persistedSessionFile(project:string):string {
 const files=readSessionFiles(),key=normalizeProjectPath(project)
 const value=files[key]??files[project];return typeof value==='string'?value:''
}
const multiAgentModeCommand=(enabled=useWorkspace.getState().multiAgentEnabled)=>({type:'prompt' as const,message:`/gui-agent-mode ${JSON.stringify({enabled})}`})
const computerUseModeCommand=(enabled=useWorkspace.getState().computerUseEnabled)=>({type:'prompt' as const,message:`/gui-computer-use-mode ${JSON.stringify({enabled})}`})
const browserUseModeCommand=(enabled=useWorkspace.getState().browserUseEnabled)=>({type:'prompt' as const,message:`/gui-browser-use-mode ${JSON.stringify({enabled})}`})
// 富回答：规范文本由组件目录生成后随命令推给扩展，扩展里不存副本（目录是唯一真相源）。
const intelligentUiModeCommand=(enabled:boolean)=>({type:'prompt' as const,message:`/gui-intelligent-ui-mode ${JSON.stringify({enabled,spec:enabled?generateSpec():''})}`})
export const syncMultiAgentMode=(target:string,enabled=useWorkspace.getState().multiAgentEnabled)=>request(multiAgentModeCommand(enabled),30000,target)
export const inspectSubagent=(targetAgent:string|null,connection=activeTarget())=>request({type:'prompt',message:`/gui-agent-inspect ${JSON.stringify({target:targetAgent})}`},15000,connection)
export const messageSubagent=(targetAgent:string,message:string,mode?:'steer'|'followUp',connection=activeTarget())=>request({type:'prompt',message:`/gui-agent-message ${JSON.stringify({target:targetAgent,message,...(mode?{mode}:{})})}`},30000,connection)
export const interruptSubagent=(targetAgent:string,connection=activeTarget())=>request({type:'prompt',message:`/gui-agent-interrupt ${JSON.stringify({target:targetAgent})}`},15000,connection)
export const syncComputerUseMode=(target:string,enabled=useWorkspace.getState().computerUseEnabled)=>request(computerUseModeCommand(enabled),30000,target)
export const syncBrowserUseMode=(target:string,enabled=useWorkspace.getState().browserUseEnabled)=>request(browserUseModeCommand(enabled),30000,target)
export const effectiveIntelligentUi=(id:string)=>resolveIntelligentUi(useWorkspace.getState().intelligentUiMode,current(id).state?.model)
export const syncIntelligentUiMode=(target:string,enabled=effectiveIntelligentUi(route(target)))=>request(intelligentUiModeCommand(enabled),30000,target)
// 模式开关记在 Pi 进程内，会话文件和开关值不变时没必要在每次发送前再往返两次。
// key = 会话文件 + 三个开关值；切会话/开关变化/连接关闭时自然失效。
const syncedModes=new Map<string,string>()
const computerUseOverrides=new Map<string,boolean>()
/** Session-scoped Computer Use override (used by Companion so a global `false` never disables its `gui_task`). */
export function setSessionComputerUseOverride(target:string,enabled:boolean|null){const id=route(target);if(enabled===null)computerUseOverrides.delete(id);else computerUseOverrides.set(id,enabled);syncedModes.delete(id)}
const effectiveComputerUse=(id:string)=>computerUseOverrides.get(id)??useWorkspace.getState().computerUseEnabled
const modesKey=(id:string)=>{const s=useWorkspace.getState();return `${current(id).state?.sessionFile??''}|${s.multiAgentEnabled}|${effectiveComputerUse(id)}|${s.browserUseEnabled}|${effectiveIntelligentUi(id)}`}
const syncSessionModes=async(target:string)=>{
 const id=route(target),key=modesKey(id)
 syncedModes.delete(id)
 await Promise.all([syncMultiAgentMode(target),syncComputerUseMode(target,effectiveComputerUse(id)),syncBrowserUseMode(target),syncIntelligentUiMode(target)])
 syncedModes.set(id,key)
}
const isolatedRootConnections=new Set<string>()
const isolatedModeConnections=new Set<string>()
/** Mark a connection as owning isolated multi-root worktrees (e.g. DingTalk tasks) so project-level root sync never clobbers them with un-isolated extra roots. */
export function markIsolatedRootConnection(target:string){isolatedRootConnections.add(route(target))}
/** Mark a connection as channel-isolated so global desktop modes (gui_task, browser_*, subagent, iui) are never injected into external-triggered sessions. */
export function markIsolatedModeConnection(target:string){isolatedModeConnections.add(route(target))}
/** 让当前会话拿到项目的附加 root（`gui-workspace-set`，扩展写会话记录并注入 prompt）。 */
export const setSessionRoots=(roots:string[],target=activeTarget())=>request({type:'prompt',message:`/gui-workspace-set ${JSON.stringify({roots})}`},30000,target)
export async function syncConfiguredProjectRoots(cwd:string,target=cwd){
 const id=route(target)
 if(isolatedRootConnections.has(id))return
 const project=configuredProject(cwd)
 if(project)await setSessionRoots(projectExtraRoots(project),target)
}
/** 发送前调用：模式已同步过就直接返回，不再产生 RPC 往返。 */
const modeSyncs=new Map<string,Promise<void>>()
export async function ensureSessionModes(target=activeTarget()):Promise<void>{
 const id=route(target)
 if(isolatedModeConnections.has(id))return
 // 同一条连接同时只同步一次：切回标签页、发送前检查、连接刚起三处可能在同一拍里都要同步。
 // 等别人那轮结束后按现在的键再比一次（等的期间会话可能又换了）；自己那轮失败就像以前一样报错。
 for(let round=0;round<3;round++){
  if(syncedModes.get(id)===modesKey(id))return
  const running=modeSyncs.get(id)
  if(running){await running.catch(()=>undefined);continue}
  const task=syncSessionModes(target).finally(()=>{if(modeSyncs.get(id)===task)modeSyncs.delete(id)})
  modeSyncs.set(id,task)
  await task
 }
}
export async function refresh(target=activeTarget()){
 const id=route(target),state=await request<RpcSessionState>({type:'get_state'},30000,id)
 const previous=current(id).state
 // Pi 回的就是刚要求的那个模型 → 意图完成，之后全听 `get_state` 的。
 // 若项目级种子由尚未就绪的另一条连接（deferredModels）持有，同目录其他标签的 refresh 不能误删它。
 const connPending=pendingModels.get(id)
 if(connPending&&sameModel(connPending,state.model))pendingModels.delete(id)
 const projKey=projectKey(id),projPending=pendingModels.get(projKey)
 if(projPending&&!deferredModels.has(projKey)&&sameModel(projPending,state.model))pendingModels.delete(projKey)
 patch(id,{state})
 // 轮询缓存同步成刚拿到的真实状态：从设置页切回会话时，MetricsSync 一挂载读到的
 // 就是它，而不是切换之前的旧快照。
 queryClient.setQueryData(['pi','live-state',id],withPendingModel(state,lookupPendingModel(id)))
 const cwd=connections.get(id)?.cwd??useWorkspace.getState().cwd;if(state.sessionFile&&projectActive.get(cwd)===id)persistSession(cwd,state.sessionFile)
 // 同一个会话才作废统计（一轮结束、改名、停止之后数字变了）。会话换了的话查询 key 本来就跟着
 // sessionId 变了，新查询自己会拉；再作废一次就是切个标签拉两遍 get_session_stats。
 if(previous?.sessionId===state.sessionId)await queryClient.invalidateQueries({queryKey:['pi','live-stats',id]})
 return state}
type CachedTranscript = { transcript: Transcript; /** `${size}:${mtimeMs}` when the snapshot was taken. */ stamp?: string; /** pi 在快照那一刻的 messageCount；对不上就不能直接用（叶路径/运行时消息）。 */ count: number; /** 快照之后又收到过事件：文件戳不再代表缓存。 */ dirty: boolean }
const transcriptCache = new Map<string, CachedTranscript>()
// 画像已经不带宽带了（图片是引用），多留几条才对得上“多会话并行”。
// 6 条太窄：开着十几个会话时，来回切一次就把上一次的缓存挤掉，于是每次切都
// 重读一遍会话文件。transcript 里图片已经是路径/引用，多留几条的成本很小。
const TRANSCRIPT_CACHE_LIMIT = 16
/** 会话文件戳：切换会话时用它判断内存里的 transcript 还能不能直接用。 */
const fileStamp = (stamp: { size: number; mtimeMs: number }) => `${stamp.size}:${stamp.mtimeMs}`
// 这两条都只在本机有意义：手机没有这台机器的磁盘，也没有 transcript 缓存。
export async function sessionStamp(sessionPath: string) {
 return mobileRuntime() ? undefined : invoke<{ size: number; mtimeMs: number }>('session_stamp', { sessionPath })
}
/**
 * 直接读会话 JSONL 生成显示消息（`history::project`）。
 *
 * `get_messages` 会让 pi 把整段历史（含 base64 图片）重新序列化：169 MB 的会话要
 * 1.09s / 168.8 MB。这里读同一份文件，图片换成 `{session, at, ordinal}` 引用。
 * 只有 `exact` 且条数与 `get_state.messageCount` 一致才会被采用。
 */
export async function sessionProject(sessionPath: string, leaf?: string) {
 return mobileRuntime() ? undefined : invoke<{ messages: PiMessage[]; count: number; exact: boolean; leaf?: string | null }>('session_project', { sessionPath, leaf })
}

/**
 * 读一次会话 JSONL 并把结果放进 transcript 缓存。
 *
 * 多会话同时跑是这个应用的常态：正在跑（`dirty`）的条目绝不被预取覆盖；缓存里
 * 已有的干净条目只要文件戳没变就原样返回，悬停与打开都不会重复读盘。
 */
export type PrimedProjection = { transcript: Transcript; count: number; exact: boolean }
const PREVIEW_CACHE_LIMIT = 16
/** 分支会话（`exact: false`）的快速预览缓存：只用于点击秒开预览，绝不当作 `loadMessages` 的权威缓存命中。 */
const previewCache = new Map<string, { transcript: Transcript; stamp?: string; count: number }>()
function rememberPreview(sessionPath: string, transcript: Transcript, stamp: string | undefined, count: number) {
 const key = sessionPathKey(sessionPath)
 previewCache.delete(key)
 previewCache.set(key, { transcript, stamp, count })
 if (previewCache.size > PREVIEW_CACHE_LIMIT) {
  const oldest = previewCache.keys().next().value
  if (oldest !== undefined) previewCache.delete(oldest)
 }
}
/** 同一个会话文件同时只读一次：悬停预取、pointerdown 预热和真正的打开会撞在同一毫秒。 */
const projectionsInFlight = new Map<string, Promise<PrimedProjection | undefined>>()
export function primeProjection(sessionPath: string): Promise<PrimedProjection | undefined> {
 if (!sessionPath || mobileRuntime()) return Promise.resolve(undefined)
 const key = sessionPathKey(sessionPath)
 const running = projectionsInFlight.get(key)
 if (running) return running
 const task: Promise<PrimedProjection | undefined> = readProjection(sessionPath, () => projectionsInFlight.get(key) !== task).finally(() => {
  if (projectionsInFlight.get(key) === task) projectionsInFlight.delete(key)
 })
 projectionsInFlight.set(key, task)
 return task
}
async function readProjection(sessionPath: string, cancelled: () => boolean): Promise<PrimedProjection | undefined> {
 const key = sessionPathKey(sessionPath)
 const existing = transcriptCache.get(key)
 if (existing?.dirty) return undefined
 const stale = () => cancelled() || transcriptCache.get(key) !== existing || existing?.dirty
 // Stamp before reading. A concurrent append must invalidate these bytes on the next load.
 const stamp = await sessionStamp(sessionPath).catch(() => undefined)
 if (stale()) return undefined
 const stampKey = stamp ? fileStamp(stamp) : undefined
 if (existing && stampKey && existing.stamp === stampKey) return { transcript: existing.transcript, count: existing.count, exact: true }
 const existingPreview = previewCache.get(key)
 if (existingPreview && stampKey && existingPreview.stamp === stampKey) return { transcript: existingPreview.transcript, count: existingPreview.count, exact: false }
 const projection = await sessionProject(sessionPath).catch(() => undefined)
 if (stale() || !projection || projection.messages.length === 0) return undefined
 const transcript = hydrate(projection.messages)
 if (projection.exact) {
  previewCache.delete(key)
  rememberTranscript(sessionPath, transcript, stampKey, projection.count)
  return { transcript, count: projection.count, exact: true }
 }
 rememberPreview(sessionPath, transcript, stampKey, projection.count)
 return { transcript, count: projection.count, exact: false }
}

/** 鼠标悬停时预取一条会话（同一个 `history::project`）。 */
export function prefetchSession(sessionPath: string) {
  if (!sessionPath) return
  // 悬停意图：指针扫过一个列表时会连发十几个 pointerenter，每一个都去读一遍
  // 会话 JSONL（大的几百 MB）再加一个 hydrate，主线程就会一顿一顿的。只给
  // “停下来”的那一条预取，而且一次只预取一条。
  hoverPath = sessionPath
  if (hoverTimer) clearTimeout(hoverTimer)
  hoverTimer = setTimeout(() => {
    hoverTimer = undefined
    enqueuePrefetch(hoverPath)
  }, PREFETCH_HOVER_MS)
}

const PREFETCH_HOVER_MS = 220
const PREFETCH_QUEUE_LIMIT = 2
let hoverTimer: ReturnType<typeof setTimeout> | undefined
let hoverPath = ""
let prefetching = false
const prefetchQueue: string[] = []

function enqueuePrefetch(sessionPath: string) {
  if (!sessionPath || mobileRuntime()) return
  const key = sessionPathKey(sessionPath)
  // 已经有干净缓存（文件戳没变）就不用再走一次读盘 + hydrate。
  const cached = transcriptCache.get(key)
  if (cached && !cached.dirty) return
  if (prefetchQueue.some(item => sessionPathKey(item) === key)) return
  prefetchQueue.push(sessionPath)
  // 扫过一长串会话时只保留最近的两条，不排队几十个读盘任务。
  while (prefetchQueue.length > PREFETCH_QUEUE_LIMIT) prefetchQueue.shift()
  void drainPrefetch()
}

async function drainPrefetch() {
  if (prefetching) return
  prefetching = true
  try {
    while (prefetchQueue.length) {
      const next = prefetchQueue.shift()!
      const span = perfSpan("prefetch-session", next.split(/[\\/]/).at(-1))
      try {
        await primeProjection(next)
      } catch {
        // 预取失败不影响任何东西：真正打开时会再读一次。
      } finally {
        span.end()
      }
    }
  } finally {
    prefetching = false
  }
}
function rememberTranscript(sessionPath: string, transcript: Transcript, stamp: string | undefined, count: number) {
 const key = sessionPathKey(sessionPath)
 transcriptCache.delete(key)
 transcriptCache.set(key, { transcript, stamp, count, dirty: false })
 if (transcriptCache.size > TRANSCRIPT_CACHE_LIMIT) {
  const oldest = transcriptCache.keys().next().value
  if (oldest !== undefined) transcriptCache.delete(oldest)
 }
}
export function cachedTranscript(sessionPath: string): Transcript | undefined { return transcriptCache.get(sessionPathKey(sessionPath))?.transcript }
/** 秒开预览用的缓存（含分支会话的快速投影），只用于先画正文、不跳过权威对账。 */
export function cachedPreviewTranscript(sessionPath: string): Transcript | undefined {
 const key = sessionPathKey(sessionPath)
 return transcriptCache.get(key)?.transcript ?? previewCache.get(key)?.transcript
}
export function forgetCachedTranscript(sessionPath: string) {
 const key = sessionPathKey(sessionPath)
 transcriptCache.delete(key)
 previewCache.delete(key)
 projectionsInFlight.delete(key)
}

function sameMessageContent(left: PiMessage["content"], right: PiMessage["content"]): boolean {
 if (left === right) return true
 if (typeof left === "string" || typeof right === "string") return left === right
 if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
 for (let i = 0; i < left.length; i += 1) {
  const a = left[i], b = right[i]
  if (a.type !== b.type || a.text !== b.text || a.thinking !== b.thinking || a.id !== b.id || a.name !== b.name) return false
  if (a.type === "image") {
   if (a.mimeType !== b.mimeType || a.url !== b.url) return false
   // Rust 投影用 session/at/ordinal 引用历史图片，Pi get_messages 带 file/data，两者表现形式不同时需落盘权威版本。
   if (a.file !== b.file || a.data !== b.data || a.session !== b.session || a.at !== b.at || a.ordinal !== b.ordinal) return false
  }
  if (a.type === "toolCall" && a.arguments !== b.arguments) {
   if (JSON.stringify(a.arguments) !== JSON.stringify(b.arguments)) return false
  }
 }
 return true
}

/** 预览投影与 Pi 权威 `get_messages` 语义完全一致时沿用旧引用，避免对账落地后再闪一次重渲。 */
function sameHydratedTranscript(left: Transcript, right: Transcript): boolean {
 if (left === right) return true
 if (left.loading || left.running !== right.running || left.compacting !== right.compacting) return false
 if (left.messages.length !== right.messages.length) return false
 for (let i = 0; i < left.messages.length; i += 1) {
  const a = left.messages[i].message, b = right.messages[i].message
  if (
   a.role !== b.role ||
   a.timestamp !== b.timestamp ||
   a.stopReason !== b.stopReason ||
   a.errorMessage !== b.errorMessage ||
   a.command !== b.command ||
   a.output !== b.output ||
   a.summary !== b.summary
  ) return false
  if (!sameMessageContent(a.content, b.content)) return false
 }
 const leftKeys = Object.keys(left.tools), rightKeys = Object.keys(right.tools)
 if (leftKeys.length !== rightKeys.length) return false
 for (const key of rightKeys) {
  const a = left.tools[key], b = right.tools[key]
  if (!a || a.name !== b.name || a.running !== b.running || a.isError !== b.isError || a.result !== b.result) return false
  if ((a.images?.length ?? 0) > 0 || (b.images?.length ?? 0) > 0) return false
  if (Boolean(a.details) !== Boolean(b.details)) return false
  if (a.details && b.details && JSON.stringify(a.details) !== JSON.stringify(b.details)) return false
 }
 return true
}

/**
 * 用 Rust 的 JSONL 投影替换 pi 的 `get_messages`，条数与 pi 核对一致才采用。
 *
 * `messageCount` 是 pi 在内存里的真实条数：叶路径（会话树导航）、未落盘的运行时
 * 消息、压缩投影任一不同，这里就会对不上，于是调用方退回 `get_messages`。
 */
/**
 * `stamp` 是调用方在读文件**之前**取的文件戳（缓存校验那一次）。装完就拿它记缓存，不再 stat
 * 第二次：读的过程中文件若变了，记下的戳就比文件旧，下次校验必然对不上 → 重读，方向是安全的。
 */
async function adoptProjection(id: string, sessionFile: string, messageCount: number, stale: () => boolean, stamp?: { size: number; mtimeMs: number }): Promise<boolean> {
 const span = perfSpan('adopt-projection', sessionFile.split(/[\\/]/).at(-1))
 try {
 const projection = await sessionProject(sessionFile).catch(() => undefined)
 if (stale()) return false
 if (!projection || !projection.exact || projection.count !== messageCount) return false
 const transcript = hydrate(projection.messages)
 ownTranscript(id, sessionFile)
 patch(id, { transcript })
 if (!stale()) rememberTranscript(sessionFile, transcript, stamp ? fileStamp(stamp) : undefined, projection.count)
 return true
 } finally { span.end() }
}

/**
 * 把一条连接的历史装进 transcript。
 *
 * 三条路，从快到慢：
 *
 * 1. 内存缓存（文件戳 + 条数都对得上）——一次 stat；
 * 2. Rust 读会话 JSONL（`history::project`）——百毫秒级，图片只剩引用；
 * 3. pi 的 `get_messages`——慢（大会话 1.1s、169 MB），只在投影不适用时兜底。
 *
 * `hintSessionPath` 是调用方已经 `switch_session` 成功的会话文件：有它就能在
 * `get_state`（pi 自己加载会话，169 MB 要 0.9s）之前先把历史画出来，等 pi 的
 * messageCount 回来再确认。
 */
/**
 * 同一条连接同时只能有一次历史装载。
 *
 * 切换会话、`agent_settled`、重连回来的 `get_state` 都会叫它：并发两次大会话的
 * 装载就是两份 `get_messages` 的峰值内存叠在一起（169 MB 的会话在 pi 里是几十万
 * 条 JSON 对象），那是真正会把整台机器拖进 swap 的东西。
 *
 * 但「后来的直接返回前一个的 promise」是错的：前一个是为一个会话（甚至一份切换前的
 * `get_state`）发起的，它跑完会把那个会话的 transcript 盖到连接上，而 pi 已经在另一个
 * 会话了 —— 标题是 B、正文是 A，B 的后续事件再接到 A 的消息后面。现在改成「代际 +
 * 顺序」：后到的装载让前一个在下一个检查点静默退出（不再 patch），并等它的重活落地
 * 后再自己跑，内存约束不变。
 */
const loadsInFlight=new Map<string,Promise<void>>()
const loadGenerations=new Map<string,number>()
export function loadMessages(target=activeTarget(),hintSessionPath?:string,knownState?:RpcSessionState):Promise<void>{
 const id=route(target)
 const generation=(loadGenerations.get(id)??0)+1
 loadGenerations.set(id,generation)
 const superseded=loadsInFlight.get(id)
 // 计数在等前一个落地之前就加上：切回这条连接的人看到的仍然是「正在装载」，骨架屏不会先收掉再上。
 loadingConnections.set(id,(loadingConnections.get(id)??0)+1)
 const task=(async()=>{
  if(superseded){try{await superseded}catch{/* 被取代那次的失败由它自己的调用方处理，这里只等它落地。 */}}
  if(loadGenerations.get(id)!==generation)return
  await runLoadMessages(id,hintSessionPath,generation,knownState)
 })().finally(()=>{
  const left=(loadingConnections.get(id)??1)-1
  if(left>0)loadingConnections.set(id,left);else loadingConnections.delete(id)
  if(loadsInFlight.get(id)===task)loadsInFlight.delete(id)
 })
 loadsInFlight.set(id,task)
 return task
}
async function runLoadMessages(id:string,hintSessionPath:string|undefined,generation:number,knownState?:RpcSessionState){
 const span=perfSpan('load-history',hintSessionPath?hintSessionPath.split(/[\\/]/).at(-1):id)
 const stale=()=>loadGenerations.get(id)!==generation
 try{
  if(hintSessionPath){
   // 调用方已经 switch_session 成功（或 --session 启动）：先把文件读出来画上，pi 的 get_state 慢多少都无所谓。
   const primed=await primeProjection(hintSessionPath).catch(()=>undefined)
   if(stale())return
   if(primed){
    const cur=current(id).transcript
    const allowPreview=primed.exact||cur.loading||cur.messages.length===0
    if(allowPreview){
     ownTranscript(id,hintSessionPath,{pending:true})
     if(cur!==primed.transcript)patch(id,{transcript:primed.transcript})
    }
   }
  }
  // pi 的内存状态是唯一能对账的东西：sessionFile、messageCount、是否在跑。
  // 调用方刚拿过目标会话自己的 get_state（`--session` 直开路径）时直接复用，省一次往返。
  let state:RpcSessionState
  if(knownState){
   patch(id,{state:knownState})
   state=knownState
  }else{
   state=await refresh(id)
  }
  if(stale())return
  const sessionFile=state.sessionFile
  // 全新空会话（非历史加载且 Pi 报告 0 条消息）：免去无意义的 sessionStamp /
  // adoptProjection / get_messages 往返；如果用户在启动途中已经发出第一条消息的
  // 乐观预览，保留该预览不被空列表冲掉。
  if(!hintSessionPath&&state.messageCount===0&&!state.isStreaming&&!state.isCompacting){
   ownTranscript(id,sessionFile)
   const cur=current(id).transcript
   if(cur.messages.some(isQueuedPreview)||cur.submitted){
    if(cur.loading)patch(id,{transcript:transcriptLoading(cur,false)})
   }else if(!sameHydratedTranscript(cur,emptyTranscript())){
    patch(id,{transcript:emptyTranscript()})
   }
   return
  }
  const readAuthoritative=async()=>{
   // Pi may be on either of two equal-length leaves. Its answer belongs to this
   // worker, not to every future opener of the same (unchanged) JSONL file.
   if(sessionFile)forgetCachedTranscript(sessionFile)
   const data=await request<{messages:PiMessage[]}>({type:'get_messages'},60000,id)
   if(stale())return
   const transcript=hydrate(data.messages)
   ownTranscript(id,sessionFile)
   if(!sameHydratedTranscript(current(id).transcript,transcript))patch(id,{transcript})
  }
  // 一次装载只 stat 一次：缓存校验和随后的记录共用同一份文件戳。
  const stamp=sessionFile?await sessionStamp(sessionFile).catch(()=>undefined):undefined
  if(stale())return
  const cached=sessionFile?transcriptCache.get(sessionPathKey(sessionFile)):undefined
  if(cached&&!cached.dirty&&stamp&&fileStamp(stamp)===cached.stamp&&cached.count===state.messageCount){
   // 文件没动过、条数也对得上：这份 transcript 就是 pi 会返回的东西。
   ownTranscript(id,sessionFile)
   if(current(id).transcript!==cached.transcript)patch(id,{transcript:cached.transcript})
  }else if(!(sessionFile&&await adoptProjection(id,sessionFile,state.messageCount,stale,stamp))){
   if(stale())return
   await readAuthoritative()
  }
  if(stale())return
  const currentTranscript=current(id).transcript
  if(state.isStreaming||state.isCompacting){
   const running={...currentTranscript,running:state.isStreaming,compacting:state.isCompacting,phase:state.isCompacting?'正在压缩上下文':'正在运行',active:currentTranscript.messages.findLastIndex(item=>item.message.role==='assistant')}
   patch(id,{transcript:running})
  }
 }catch(error){
  // 骨架屏必须跟着失败一起收起来，否则加载失败后面板就永远停在骨架屏上。
  // 被取代的那次不算失败：接管它的新装载会把自己的骨架屏收掉。
  if(!stale())patch(id,{transcript:transcriptLoading(current(id).transcript,false)})
  throw error
 }finally{
  span.end()
 }
}
/** 这条连接的历史消息是否正在加载（供切面时决定要不要收骨架屏）。 */
export function isLoadingConnection(id:string){return (loadingConnections.get(id)??0)>0}

// The connection/session modules are built on these internals; export them so
// the shared state stays owned by one module instead of being copied around.
export {
  SESSION_FILES_KEY,
  LEGACY_SESSION_FILES_KEY,
  REMOTE_CONNECTION_KEY,
  pending,
  snapshots,
  connections,
  projectActive,
  sessionOwners,
  eventQueues,
  sessionMetadataPending,
  reconnectingProjects,
  pendingModels,
  deferredModels,
  deferredThinkingLevels,
  projectKey,
  fresh,
  snapshot,
  route,
  activeTarget,
  connectionsFor,
  connectionsForProject,
  isolatedRootConnections,
  isolatedModeConnections,
  readSessionFiles,
  writeSessionFiles,
  persistSession,
  current,
  scanFirstUserTitle,
  sameLiveSessions,
  syncLiveSessions,
  invalidateSessionList,
  ensureSessionMetadata,
  snapshotListeners,
  notifySnapshot,
  patch,
  failPending,
  applyEvent,
  burstEvents,
  BACKGROUND_FLUSH_MS,
  cancelFlush,
  scheduleFlush,
  flushEvents,
  clearEvents,
  dispatch,
  asRemoteCommand,
  sendCommand,
  multiAgentModeCommand,
  computerUseModeCommand,
  browserUseModeCommand,
  syncedModes,
  modesKey,
  syncSessionModes,
  projectDisconnected,
  transcriptCache,
  rememberTranscript,
  loadingConnections,
  transcriptOwners,
  connectionHandoffs,
  closingConnections,
  loadGenerations,
};
export type { Pending };
