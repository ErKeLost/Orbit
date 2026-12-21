import { readLocalState } from './local-state'
import {emptyTelemetry,observe,type Telemetry} from './telemetry'
import { create } from 'zustand'
import { useStoreWithEqualityFn } from 'zustand/traditional'
import { createContext, useContext } from 'react'
import { emptyTranscript, reduceEvent, type Event, type Transcript, type RpcSessionState, type UiRequest } from './protocol'
import { parseAgentSnapshot, type AgentSnapshot } from './agents'
import type { RemoteTheme } from './remote-protocol'
import { parseIntelligentUiMode, type IntelligentUiMode } from '../features/iui/models'
export type Panel = 'chat' | 'sessions' | 'tree' | 'commands' | 'settings' | 'mobile-access' | 'changes' | 'pi-tools' | 'inbox' | 'search' | 'automations' | 'notes' | 'artifacts' | 'voice' | 'desktop-companion' | 'dingtalk' | 'douyin' | 'iui-gallery'
export type SettingsPage = 'general' | 'appearance' | 'chat' | 'skills' | 'inbox' | 'providers' | 'computer-use' | 'browser' | 'screen' | 'sessions' | 'tree' | 'pi-tools' | 'changes' | 'integrations' | 'keybindings' | 'voice' | 'usage' | 'diagnostics' | 'dingtalk' | 'douyin'
export type WorkspaceMode = 'project' | 'home'
export type RuntimeTarget = 'unknown' | 'browser' | 'desktop' | 'mobile'
/** One session that has a live pi connection, foreground or background. */
export type LiveSession = { path: string; cwd: string; connectionId?: string; title: string; running: boolean; needsInput?: boolean; modified?: string }
export type Workspace = {
  telemetry:Telemetry; inspector:boolean; transcript: Transcript; state: RpcSessionState | null; connection: 'offline' | 'connecting' | 'online';
  runtimeTarget:RuntimeTarget; runtimePlatform:string; remoteTheme:RemoteTheme|null; remoteMachineName:string; cwd:string; connectionId:string; homeDir:string; workspaceMode:WorkspaceMode; piVersion:string; panel:Panel; settingsPage:SettingsPage; error:string | null; draft:string;
  dialogs:UiRequest[]; notices:string[]; statuses:Record<string,string>; widgets:Record<string,string[]>; liveSessions:LiveSession[]; agents:AgentSnapshot | null; multiAgentEnabled:boolean; computerUseEnabled:boolean; browserUseEnabled:boolean; intelligentUiMode:IntelligentUiMode;
  /** Whether the floating screen window is open. Independent of the panel. */
  screenPip:boolean; screenExpanded:boolean;
  set: (patch: Partial<Omit<Workspace,'set'|'event'|'updateAgentSnapshot'>>) => void; event:(event:Event)=>void; updateAgentSnapshot:(input:unknown)=>void;
}
export function isSessionBusy({ transcript }: Pick<Workspace, 'transcript'>): boolean {
  return transcript.running || transcript.submitted || transcript.compacting;
}

// 多 Agent 默认开启：内置 research / verifier 等角色和隔离 worktree 委派随时可用。
const initialMultiAgentMode=()=>readLocalState('pi-gui.multiAgentEnabled')!=='false'
const initialComputerUseMode=()=>readLocalState('pi-gui.computerUseEnabled')==='true'
// Browser Use 默认开启：它只驱动自己那个 Chrome，不碰用户的桌面；关掉后扩展里的
// /gui-browser-use-mode 才不会把 browser_* 工具放回工具集。
const initialBrowserUseMode=()=>readLocalState('pi-gui.browserUseEnabled')!=='false'
// 富回答（Intelligent UI）：auto 按模型分级，前沿模型默认开；规范在会话模式同步时推给 Pi。
const initialIntelligentUiMode=()=>parseIntelligentUiMode(readLocalState('pi-gui.intelligentUiMode'))
// Even selecting the already visible panel supersedes an unfinished launch or session switch.
let panelRevision = 0
export const currentPanelRevision = () => panelRevision

export const workspaceStore=create<Workspace>((set,get)=>({
  telemetry:emptyTelemetry(),inspector:false,transcript:emptyTranscript(),state:null,connection:'offline',runtimeTarget:'unknown',runtimePlatform:'',remoteTheme:null,remoteMachineName:'',cwd:'',connectionId:'',homeDir:'',workspaceMode:'project',piVersion:'',panel:'chat',settingsPage:'general',error:null,draft:'',dialogs:[],notices:[],statuses:{},widgets:{},liveSessions:[],agents:null,multiAgentEnabled:initialMultiAgentMode(),computerUseEnabled:initialComputerUseMode(),browserUseEnabled:initialBrowserUseMode(),intelligentUiMode:initialIntelligentUiMode(),screenPip:false,screenExpanded:false,
  set:(patch)=>{
    if(patch.panel !== undefined) panelRevision += 1
    const current = get()
    for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
      if (!Object.is(current[key], patch[key])) {
        set(patch)
        return
      }
    }
  },
  updateAgentSnapshot:(input)=>set(current=>{
    if(input==null||input==='')return {agents:null}
    const agents=parseAgentSnapshot(input)
    return agents?{agents}:current
  }),
  event:(event)=>set(current=>({transcript:reduceEvent(current.transcript,event),telemetry:observe(current.telemetry,event)})),
}))

/**
 * Session panes (Orbit's `TranscriptPool` spirit): a pane can show any pi
 * connection, not just the one the shell projects. `lib/rpc.ts` already keeps a
 * full projection per connection, so a pane that is scoped to a connection
 * reads that snapshot merged over the app-level state, and its writes go back
 * through `patchConnectionSnapshot`.
 *
 * Every existing `useWorkspace(selector)` call keeps working: without a
 * `SessionScope` it reads the app store, inside one it reads that pane's
 * connection.
 */
export type WorkspaceStore = Pick<typeof workspaceStore, 'getState' | 'getInitialState' | 'setState' | 'subscribe'>;

export const SessionScopeContext = createContext<WorkspaceStore | null>(null);

function useStoreSelector<T>(store: WorkspaceStore, selector: (state: Workspace) => T): T {
  return useStoreWithEqualityFn(store, selector, Object.is);
}

/** The store a component should read: its pane's connection when scoped. */
export function useWorkspaceStore(): WorkspaceStore {
  return useContext(SessionScopeContext) ?? workspaceStore;
}

export function useWorkspace<T>(selector: (state: Workspace) => T): T {
  const scoped = useContext(SessionScopeContext);
  return useStoreSelector(scoped ?? workspaceStore, selector);
}

useWorkspace.getState = workspaceStore.getState;
useWorkspace.setState = workspaceStore.setState;
useWorkspace.subscribe = workspaceStore.subscribe;
useWorkspace.getInitialState = workspaceStore.getInitialState;
