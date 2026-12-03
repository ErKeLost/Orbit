import {useEffect} from 'react'
import {useQuery} from '@tanstack/react-query'
import type {RpcSessionState} from '@earendil-works/pi-coding-agent'
import {isSessionReplacing,patchConnectionSnapshot,pendingModel,requestWithRecovery,route} from './rpc'
import {withPendingModel} from './protocol'
import {runtimeErrorToShow} from './runtime-error'
import {useWorkspace} from './store'
import {usePageVisible} from './page-visibility'

// get_state 的返回是浅层可序列化对象，用 JSON 比较足够；体积很小（不含消息）。
function sameShallowJson(a:unknown,b:unknown){
 if(a===b)return true
 try{return JSON.stringify(a)===JSON.stringify(b)}catch{return false}
}

export function MetricsSync(){
 const cwd=useWorkspace(s=>s.cwd),connectionId=useWorkspace(s=>s.connectionId)
 const visible=usePageVisible()
 const online=useWorkspace(s=>s.connection==='online')
 // 轮询节奏跟着回合走。空转时 `get_state` 从 2 s 放到 10 s，`/gui-observe` 从 5 s
 // 放到 20 s：后者在扩展里要现拼整份 systemPrompt（几十 KB）再 JSON.stringify
 // 走 stdio，是空闲时最贵的一次周期性工作，而空闲时它几乎不会变。
 // 回合是否在跑由事件驱动（`agent_start`/`agent_end`），轮询只是兜底。
 const running=useWorkspace(s=>s.transcript.running)
 const target=connectionId||cwd
 // 回到会话（或重连）时一律重新读一次：provider 刚换过的话，缓存里那份是旧的。
 // 回到会话（或重连）时一律重新读一次：provider 刚换过的话，缓存里那份是旧的。
 // `activateConnection` 切过去的那一刻已经把快照里的状态写进这个 key，紧接着的 `refresh`
 // 也会拉一次；1 秒内算新鲜，只是不让这两次同一个 get_state 挤在同一拍里。
 const state=useQuery({queryKey:['pi','live-state',target],queryFn:()=>requestWithRecovery<RpcSessionState>({type:'get_state'},30000,target),enabled:online&&visible&&Boolean(target),refetchInterval:running?2000:10000,staleTime:1000,refetchOnMount:'always'})
 const capabilities=useQuery({queryKey:['pi','capabilities',target],queryFn:()=>requestWithRecovery<{commands:{name:string}[]}>({type:'get_commands'},30000,target),enabled:online&&Boolean(target)})
 // 会话正在换（new/switch/clone/fork）时让开：`/gui-observe` 会落在马上就要作废的
 // 会话上，pi 会把它当过期扩展 ctx 拒掉。换完下一轮 5 秒定时自己会补上。
 const observation=useQuery({
  queryKey:['pi','runtime-snapshot',target],
  queryFn:async()=>{
   if(isSessionReplacing(route(target)))return true
   await requestWithRecovery({type:'prompt',message:'/gui-observe'},30000,target)
   return true
  },
  enabled:online&&visible&&Boolean(target)&&!!capabilities.data?.commands.some(c=>c.name==='gui-observe'),
  refetchInterval:running?5000:20000,
  // 心跳每 5 秒自己重来一次，而且掉线时 requestWithRecovery 已经在重连了：
  // react-query 再退避重试只会把一次抖动拖成好几秒，让用户看见一条本会消失的报错。
  retry:false,
 })
 useEffect(()=>{
  if(!state.data||!online||useWorkspace.getState().connectionId!==connectionId)return
  const current=useWorkspace.getState()
  // 刚选好、Pi 还没确认的模型优先：轮询回来的是重连后的默认（旧）模型。
  const polled=withPendingModel(state.data,pendingModel(target))
  const phase=state.data.isCompacting?'正在压缩上下文':state.data.isStreaming?current.transcript.phase:'就绪'
  // 每 2 秒轮询一次；绝大多数时候内容完全没变。结构相同就沿用旧引用，
  // 否则订阅 state / transcript 的组件（composer、模型选择器、聊天区）每 2 秒白白重渲染一次。
  const sameState=current.state!==null&&sameShallowJson(current.state,polled)
  const sameTranscript=current.transcript.running===state.data.isStreaming&&current.transcript.compacting===state.data.isCompacting&&current.transcript.phase===phase
  if(sameState&&sameTranscript)return
  // 经 `patch` 而不是直接 `set`：这条连接的快照（`snapshots`）、会话归属、transcript 缓存和
  // liveSessions 都跟着同一份写入走。直接 set 只改全局投影，标签页层读到的「是否在跑」就是旧的，
  // 预算休眠 / 范围切换会把一条其实在跑的连接当成空闲的收掉。
  patchConnectionSnapshot(connectionId,{
   ...(sameState?{}:{state:polled}),
   ...(sameTranscript?{}:{transcript:{
    ...current.transcript,
    running:state.data.isStreaming,
    compacting:state.data.isCompacting,
    phase,
   }}),
  })
 },[state.data,online,connectionId])
 // `项目尚未连接` 是重连过程中自己会好的失败，前几轮静默（见 runtime-error.ts）。
 const message=runtimeErrorToShow(observation.error,observation.failureCount)
 return message===null?null:<span className="runtime-error">SDK 状态读取失败：{message}</span>
}
