import {execFileSync} from 'node:child_process'
import {dirname,extname,join,resolve} from 'node:path'
import {chmodSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, McpServerConfig, ModelRouteRequest, ToolInfo } from '@earendil-works/pi-coding-agent'
import {registerSubagentTools,SUBAGENT_TOOL_NAMES} from './subagents/index.ts'
import {registerLifecycleHooks} from './lifecycle-hooks.ts'
import {registerGoalMode} from './goal-mode.ts'
import {registerWorkflowRunner} from './workflow-runner.ts'
import {registerOrchestratorRouter} from './orchestrator-router.ts'
import {registerWorkspaceLearn} from './workspace-learn.ts'
import {registerPlanMode} from './plan-mode.ts'
import {registerWorkspace} from './workspace.ts'
import {registerSessionGuard} from './session-guard.ts'
import {registerGitArchaeology} from './git-archaeology.ts'
import {registerChannelContext} from './channel-context.ts'
import {DINGTALK_REPLY_TOOL,registerDingtalkReply} from './dingtalk-reply.ts'
import {COMPUTER_USE_TOOL_NAMES,registerComputerUseMode} from './computer-use/mode.ts'
import {BROWSER_USE_TOOL_NAMES,registerBrowserUseMode} from './browser-use/mode.ts'
import {providerToolChars} from './context-payload.ts'
import {applyRequestBudget,resolveRequestBudgetSettings} from './request-budget.ts'
import type {BudgetMessage,RequestBudgetSettings} from './request-budget.ts'
import {enableFastSearchTools,FAST_SEARCH_GUIDELINE} from './search-tools.ts'
import {CURRENT_DATE_SECTION,currentDateSection} from './current-date.ts'
import {createIntelligentUiMode} from './intelligent-ui.ts'
import {USER_COMMUNICATION_GUIDELINE,STEERING_GUIDELINE} from './steering.ts'
import {addCodemodeTitleGuideline} from './codemode-title.ts'
import {enableWebSearchTool,registerWebSearch,resolveWebSearchSettings} from './web-search.ts'
import {QUESTION_DESCRIPTION,QUESTION_DISMISSED,QUESTION_TITLE,answersFromValue,formatQuestionAnswers,parseQuestions,questionPayload} from './question.ts'
// Pi official docs/extensions.md: registerCommand, getAllTools, setActiveTools,
// ExtensionCommandContext.navigateTree and setLabel. Loaded only by this GUI.
export const SESSION_META_TYPE='pi-gui-session-meta'
export const SESSION_ICONS=['file-script','bug','palette','search','file','terminal','globe','image-plus','film-strip','music-note','database','internet','list-checks','calendar','rocket','bulb','message-multiple','message-square'] as const
// Both modes own their own gating commands, so neither belongs in the generic tool list.
const COMPUTER_USE_TOOLS=new Set<string>([...COMPUTER_USE_TOOL_NAMES,...BROWSER_USE_TOOL_NAMES,DINGTALK_REPLY_TOOL])
type SessionIcon=(typeof SESSION_ICONS)[number]
export function parseSessionMetadata(raw:string):{title:string;icon:SessionIcon}|null{
  const match=raw.match(/\{[\s\S]*\}/)
  if(!match)return null
  try{
    const value=JSON.parse(match[0]) as {title?:unknown;icon?:unknown}
    const title=typeof value.title==='string'?Array.from(value.title.replace(/\s+/g,' ').trim()).slice(0,24).join(''):''
    if(!title)return null
    const icon=typeof value.icon==='string'&&SESSION_ICONS.includes(value.icon as SessionIcon)?value.icon as SessionIcon:'message-square'
    return {title,icon}
  }catch{return null}
}
export function applyGuiToolSelection(requested:string[],active:string[]):string[]{
  return [...new Set([...requested.filter(name=>!COMPUTER_USE_TOOLS.has(name)),...active.filter(name=>COMPUTER_USE_TOOLS.has(name))])]
}
function toolChars(tool: ToolInfo) {
  return JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length
}
function contextBreakdown(pi: ExtensionAPI, providerChars: number | undefined) {
  const active = new Set(pi.getActiveTools())
  return {
    toolChars: providerChars ?? pi.getAllTools().filter(tool => active.has(tool.name)).reduce((total, tool) => total + toolChars(tool), 0),
  }
}
/**
 * Composer ghost text (「联想」). Codex 的提示词补全：把输入框里没写完的一句
 * 交给会话自己的模型续一句，GUI 画在光标后面。纯计算留在这里，命令只负责
 * 取模型和回传，方便单测。
 *
 * 两种补全共用同一条命令：
 * * 草稿非空 —— 你正在打字，把这句话接完；
 * * 草稿为空 —— 一轮刚结束，猜你接下来会说什么（带上 `turn`，用户一旦发出
 *   下一句，上一轮的猜测必须自己作废）。
 *
 * 结构沿袭 pi 自己的压缩 agent（`core/compaction/compaction.js`）：
 * system 只讲角色与禁令，数据一律包在标签里（`<conversation>` / `<draft>`），
 * 真正的指令放在最后并用 EXACT format 给出输出骨架；对话必须先序列化成带
 * `[User]:` / `[Assistant]:` 前缀的文本再塞进标签，否则模型会把它当成一段
 * 聊天接着往下说。返回后过同一道闸门：截断的、报错的、想调工具的一律不用。
 */
export const SUGGEST_SYSTEM=`You are a composer completion assistant. You read a coding session and produce exactly one piece of text for the user's input box, following the format in the final instruction.

Do NOT answer the conversation. Do NOT explain your reasoning. Do NOT write any sentence of your own around the answer. Output ONLY the <text></text> block the instruction asks for.`
/** 上限按任务给：一句最长 60 字，中文一个字符可能占到两个 token。 */
export const SUGGEST_MAX_TOKENS=200
/**
 * pi 的序列化预算是 token 级的（`reserveTokens`）；这里是同一思路的字符版：一次
 * 补全不值得付整轮上下文的钱。整体只留最后这么多字。
 */
const CONVERSATION_MAX_CHARS=1600
/**
 * 单条工具结果 / thinking 的上限。pi 的 `truncateForSummary` 用的是 2000 字，那是
 * 按它自己的上下文预算定的比例；这里是窗口的四分之一。关键不是数字，是**不是
 * 整条塞进去**：超出部分丢掉，只留一句标明了截掉多少字的尾巴。
 */
const TOOL_RESULT_MAX_CHARS=400
const THINKING_MAX_CHARS=400
const TOOL_CALL_MAX_CHARS=160
/**
 * 一条 assistant 消息最多列几个调用。pi 的压缩 agent 根本不复述调用，它把
 * `read`/`write`/`edit` 抽成一份文件清单（`computeFileLists`）。补全需要知道
 * “在碰哪些文件”，但不需要读完每一次调用，两个够看懂这一轮在干什么。
 */
const TOOL_CALLS_PER_MESSAGE=2
/** 续写草稿的指令。放在数据后面，用 EXACT format 给出输出骨架。 */
export function continueInstructions(draft:string):string{return `# Instructions
Complete the message the user is typing. The text already in the input box is:

<draft>
${draft}
</draft>

Output the continuation alone, wrapped in <text></text>, so that the draft and the output read as one sentence when joined.

RULES:
- CONTINUE, never repeat: the output is appended to the draft verbatim, so restating any part of the draft is wrong.
- Same language and tone as the draft. At most one short clause, 60 characters or fewer.
- Preserve file paths, identifiers and command names exactly as the draft spells them.
- Do not introduce file paths, identifiers, URLs, names or numbers that are not already in the draft or the conversation.
- If no continuation is clearly warranted, output an empty block: <text></text>

Example: for the draft \`把测试\` a correct answer is <text>补上</text>; <text>把测试补上</text> is wrong because it repeats the draft.`}
/** 猜下一句的指令。 */
export const NEXT_INSTRUCTIONS=`# Instructions
The agent has just finished a turn. Predict what the user will type next and output that sentence alone, wrapped in <text></text>.

RULES:
- Write the user's own instruction, exactly as the user would type it. Never ask the user a question and never describe yourself.
- One sentence, 60 characters or fewer, in the language of the conversation.
- Ground it in the turn that just finished: verify the change, take the next step, or finish what was left undone. Name the actual files, symbols or commands from the conversation when they are relevant.
- Preserve file paths, identifiers and command names exactly as the conversation spells them.
- Do not introduce file paths, identifiers, URLs, names or numbers that are not in the conversation.
- If nothing sensible comes to mind, output an empty block: <text></text>

Example: <text>把刚才的改动补上测试。</text>`
type SessionContentBlock={type?:string;text?:string;thinking?:string;name?:string;arguments?:Record<string,unknown>}
type SessionMessageShape={role?:string;content?:unknown;isError?:boolean}
function squash(value:string):string{return value.replace(/\s+/g,' ').trim()}
function clip(text:string,limit:number,side:'head'|'tail'='head'):string{
  if(text.length<=limit)return text
  const dropped=text.length-limit,body=side==='head'?text.slice(0,limit):text.slice(-limit)
  return side==='head'?`${body}\n[... ${dropped} more characters truncated]`:`[... ${dropped} earlier characters truncated]\n${body}`
}function blocksOf(message:SessionMessageShape):SessionContentBlock[]{return Array.isArray(message.content)?message.content as SessionContentBlock[]:[]}
function textOf(message:SessionMessageShape):string{
  if(typeof message.content==='string')return message.content
  return blocksOf(message).filter(block=>block.type==='text').map(block=>String(block.text??'')).join(' ')
}
function thinkingOf(blocks:SessionContentBlock[]):string{
  return blocks.filter(block=>block.type==='thinking').map(block=>String(block.thinking??'')).join('\n')
}
function toolCallsOf(blocks:SessionContentBlock[]):string{
  const calls=blocks.filter(block=>block.type==='toolCall').map(block=>{
    const args=Object.entries(block.arguments??{}).map(([key,value])=>`${key}=${JSON.stringify(value)}`).join(', ')
    return `${String(block.name??'tool')}(${clip(args,TOOL_CALL_MAX_CHARS)})`
  })
  if(!calls.length)return ''
  const shown=calls.slice(0,TOOL_CALLS_PER_MESSAGE)
  const rest=calls.length-shown.length
  return rest>0?`${shown.join('; ')}; …+${rest} more`:`${shown.join('; ')}`
}
// ---------------------------------------------------------------------------
// File inventory, lifted from pi's compaction agent (`utils.js`): tool calls
// collapse into a deduplicated, sorted list of what was read and what was
// written/edited, formatted as XML. This is how the agent says “what happened”
// without replaying every call and every result.
// ---------------------------------------------------------------------------
type FileOps={read:Set<string>;written:Set<string>;edited:Set<string>}
function createFileOps():FileOps{return {read:new Set(),written:new Set(),edited:new Set()}}
function addFileOp(toolName:string|undefined,args:Record<string,unknown>|undefined,ops:FileOps):void{
  const path=typeof args?.path==='string'?args.path:undefined
  if(!path)return
  if(toolName==='read')ops.read.add(path)
  else if(toolName==='write')ops.written.add(path)
  else if(toolName==='edit')ops.edited.add(path)
}
/** 改过的文件不再算「只看过」，两边不重复。 */
export function computeFileLists(ops:FileOps):{readFiles:string[];modifiedFiles:string[]}{
  const modified=new Set([...ops.edited,...ops.written])
  return {readFiles:[...ops.read].filter(file=>!modified.has(file)).sort(),modifiedFiles:[...modified].sort()}
}
export function formatFileOperations(readFiles:string[],modifiedFiles:string[]):string{
  const sections:string[]=[]
  if(readFiles.length>0)sections.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`)
  if(modifiedFiles.length>0)sections.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`)
  return sections.length?`\n\n${sections.join('\n\n')}`:''
}
/**
 * 会话 → 文本，与 pi 的 `serializeConversation` 同形：带角色前缀、thinking / 正文 /
 * 工具调用分三行、工具结果**截取而不是整条带上**，整体只留最后 1600 字。
 *
 * 为什么一定要包成标签里的文本：pi 自己的注释——*"Serialize conversation to text so
 * model doesn't try to continue it"*。传真实消息列表，模型会把最后一轮当成待续的
 * 聊天；包进 `<conversation>` 它才当成数据读。
 */
export function suggestionConversation(ctx:ExtensionCommandContext):string{
  const lines:string[]=[]
  const ops=createFileOps()
  for(const entry of ctx.sessionManager.getEntries()){
    if(entry.type!=='message')continue
    const message=entry.message as SessionMessageShape
    if(message?.role==='user'){
      const text=squash(textOf(message))
      if(text)lines.push(`[User]: ${text}`)
      continue
    }
    if(message?.role==='assistant'){
      const blocks=blocksOf(message)
      const thinking=squash(thinkingOf(blocks))
      const text=squash(textOf(message))
      if(thinking)lines.push(`[Assistant thinking]: ${clip(thinking,THINKING_MAX_CHARS)}`)
      if(text)lines.push(`[Assistant]: ${text}`)
      // 清单要看完所有调用；展示出去的那一行才只留前两个。
      for(const block of blocks)if(block.type==='toolCall')addFileOp(block.name,block.arguments,ops)
      const calls=toolCallsOf(blocks)
      if(calls)lines.push(`[Assistant tool calls]: ${calls}`)
      continue
    }
    if(message?.role==='toolResult'){
      const text=squash(textOf(message))
      if(text)lines.push(`[Tool result${message.isError?' error':''}]: ${clip(text,TOOL_RESULT_MAX_CHARS)}`)
    }
  }
  const {readFiles,modifiedFiles}=computeFileLists(ops)
  return `${clip(lines.join('\n'),CONVERSATION_MAX_CHARS,'tail')}${formatFileOperations(readFiles,modifiedFiles)}`
}
/** 数据在前、指令在最后，中间不插一句自己的话。 */
export function suggestionUserText(draft:string,conversation:string):string{
  const context=conversation.trim()?`<conversation>\n${conversation.trim()}\n</conversation>\n\n`:''
  return draft.trim()?`${context}${continueInstructions(draft)}`:`${context}${NEXT_INSTRUCTIONS}`
}
/** pi 的 `getSummarizationFailure` 同款闸门：截断或报错的回答不能当补全。 */
export function suggestionFailure(stopReason:string|undefined,hasToolCall:boolean):boolean{
  return stopReason==='error'||stopReason==='length'||hasToolCall
}
/**
 * 模型给什么就用什么，但只认「就是续写」。
 *
 * 约定的输出是 `<text>…</text>`，一个标签比让模型转义 JSON 可靠得多；但实测
 * 小型模型经常不理格式，直接把续写本身丢回来（`改成异步的`），也有模型老老实实
 * 包成 `{"text":…}`。三种都收。没有标签也没有 JSON 时只取第一行 —— 真正的补全
 * 不会有第二行，出现第二行就是解释。
 */
export function parseSuggestionText(raw:string):string|null{
  const tagged=raw.match(/<text>([\s\S]*?)<\/text>/i)
  if(tagged)return cleanSuggestion(tagged[1]??'')
  const json=raw.match(/\{[\s\S]*\}/)
  if(json){
    try{
      const value=JSON.parse(json[0]) as {text?:unknown}
      // 是合法 JSON 但没有 text 字段：这是模型的另一个回答，不能当续写画出去。
      return typeof value.text==='string'?cleanSuggestion(value.text):null
    }catch{/* 不是合法 JSON，就当成普通回答继续往下走 */}
  }
  return cleanSuggestion(raw.split('\n')[0]??'')
}
function cleanSuggestion(value:string):string|null{
  const text=value.replace(/\s+/g,' ').replace(/^["'“”‘’]+|["'“”‘’]+$/g,'').trim()
  if(!text||text.length>SUGGEST_MAX_CHARS)return null
  return text
}
function sessionText(ctx:ExtensionCommandContext){
  return ctx.sessionManager.getEntries().flatMap(entry=>{
    if(entry.type!=='message'||!['user','assistant'].includes(entry.message.role))return []
    const content=typeof entry.message.content==='string'?entry.message.content:entry.message.content.flatMap(part=>'text'in part&&typeof part.text==='string'?[part.text]:[]).join(' ')
    const text=content.replace(/\s+/g,' ').trim()
    return text?[`${entry.message.role}: ${text}`]:[]
  }).join('\n').slice(-6000)
}
// ---------------------------------------------------------------------------
// Pi 1.0 capability surface. MCP servers, codemode, tool search, image and
// classifier models, and virtual (routing) models are all opaque to the RPC
// protocol, so the GUI reads them through these commands instead.
// ---------------------------------------------------------------------------
export const CAPABILITIES_STATUS='gui-capabilities'
export const MCP_STATUS='gui-mcp'
export const MEDIA_STATUS='gui-media'
export const VIRTUAL_MODEL_STATUS='gui-virtual-models'
export const CACHE_STATUS='gui-cache'
export const SESSION_NAME_STATUS='gui-session-name'
export const SUGGEST_STATUS='gui-suggest'
/** 上一次请求的图片裁剪结果：{limitBytes, dropped, bytesBefore, bytesAfter}。 */
export const REQUEST_BUDGET_STATUS='gui-request-budget'
/** 补全超过这个长度就说明模型没听指令，宁可不显示也不画一屏幽灵文字。 */
export const SUGGEST_MAX_CHARS=160
export const VIRTUAL_MODEL_API_ID='pi-virtual'
const AGENT_DIR=process.env.PI_CODING_AGENT_DIR||join(homedir(),'.pi/agent')
export const MEDIA_DIR=join(AGENT_DIR,'orbit-media')
const MCP_NAMESPACE_PREFIX='mcp__'
export type MediaModelInfo={provider:string;id:string;name?:string;api:string;available:boolean;input:string[]}
export type McpServerInfo={name:string;source:'extension'|'mcp.json';transport:'stdio'|'http'|'unknown';exposure?:string;description?:string;enabled?:boolean;tools:string[];extensionPath?:string}
export type RouteRule={match?:{reason?:string[];model?:string[];thinkingLevel?:string[]};model:{provider:string;id:string;thinkingLevel?:string}}
export type GuiVirtualModelInput={provider:string;id:string;name:string;thinkingLevels?:string[];contextWindow?:number;maxTokens?:number;sticky?:boolean;rules:RouteRule[]}
export type GuiCapabilities=ReturnType<typeof capabilities>
function safe<T>(produce:()=>T,fallback:T):T{try{return produce()}catch{return fallback}}
/** MCP tool names are `mcp__<server>__<tool>`; the namespace carries the server. */
export function mcpNamespace(tool:Pick<ToolInfo,'name'|'namespace'>):string|undefined{
  if(tool.namespace?.name?.startsWith(MCP_NAMESPACE_PREFIX))return tool.namespace.name
  if(!tool.name.startsWith(MCP_NAMESPACE_PREFIX))return undefined
  const [,server]=tool.name.split('__')
  return server?`${MCP_NAMESPACE_PREFIX}${server}`:undefined
}
/** Servers registered by extensions plus every server that exposed tools. */
export function collectMcpServers(pi:ExtensionAPI):McpServerInfo[]{
  const servers=new Map<string,McpServerInfo>()
  for(const server of safe(()=>pi.getMcpServers(),[])){
    const config=server.config as {command?:string;url?:string;enabled?:boolean;exposure?:string;description?:string}
    servers.set(`${MCP_NAMESPACE_PREFIX}${server.name}`,{name:server.name,source:'extension',transport:config.command?'stdio':config.url?'http':'unknown',exposure:config.exposure,description:config.description,enabled:config.enabled!==false,tools:[],extensionPath:server.extensionPath})
  }
  for(const tool of pi.getAllTools()){
    const namespace=mcpNamespace(tool)
    if(!namespace)continue
    const entry=servers.get(namespace)??{name:namespace.slice(MCP_NAMESPACE_PREFIX.length),source:'mcp.json' as const,transport:'unknown' as const,tools:[]}
    entry.tools.push(tool.name)
    servers.set(namespace,entry)
  }
  return [...servers.values()].sort((left,right)=>left.name.localeCompare(right.name))
}
function modelTypeInventory(ctx:ExtensionContext,type:'image'|'classifier'):MediaModelInfo[]{
  return safe(()=>ctx.modelRegistry.getModelsOfType(type).map(model=>({provider:model.provider,id:model.id,api:model.api,name:'name' in model&&typeof model.name==='string'?model.name:undefined,available:ctx.modelRegistry.hasConfiguredAuth(model as never),input:[...model.input]})),[])
}
function virtualModelInventory(ctx:ExtensionContext){
  return safe(()=>ctx.modelRegistry.getAll().filter(model=>model.api===VIRTUAL_MODEL_API_ID).map(model=>({provider:model.provider,id:model.id,name:model.name,thinkingLevels:model.thinkingLevels??[]})),[])
}
function capabilities(pi:ExtensionAPI,ctx:ExtensionContext){
  const tools=pi.getAllTools(),active=new Set(pi.getActiveTools()),settings=safe(()=>pi.getSettings(),undefined)
  const exposure:Record<string,number>={}
  for(const tool of tools)exposure[tool.exposure]=(exposure[tool.exposure]??0)+1
  const mcp=collectMcpServers(pi)
  const image=modelTypeInventory(ctx,'image'),classifier=modelTypeInventory(ctx,'classifier')
  return {
    tools:{total:tools.length,active:active.size,exposure,codemode:tools.some(tool=>tool.name==='codemode'),toolSearch:tools.some(tool=>tool.name==='tool_search'),mcpTools:mcp.reduce((total,server)=>total+server.tools.length,0)},
    mcp,
    media:{image,classifier,imageOptions:imageOptionsFromSettings()},
    virtualModels:virtualModelInventory(ctx),
    settings:settings?{cacheWarming:settings.cacheWarming??null,notices:settings.notices??null,codemode:settings.codemode??null,defaultTools:settings.defaultTools??null,extensions:settings.extensions??null}:null,
  }
}
export function routeMatches(rule:RouteRule,reason:string,thinkingLevel:string,previousModelId?:string):boolean{
  const match=rule.match
  if(!match)return true
  if(match.reason&&!match.reason.includes(reason))return false
  if(match.thinkingLevel&&!match.thinkingLevel.includes(thinkingLevel))return false
  if(match.model&&(!previousModelId||!match.model.includes(previousModelId)))return false
  return true
}
/** Data-driven router: the GUI describes physical targets, Pi calls `route()` per request. */
export function registerGuiVirtualModel(pi:ExtensionAPI,input:GuiVirtualModelInput):{provider:string;id:string}{
  if(!input?.provider||!input?.id||!input?.name)throw new Error('虚拟模型需要 provider、id 和 name')
  if(!Array.isArray(input.rules)||!input.rules.length)throw new Error('虚拟模型至少需要一条路由规则')
  if(input.rules.some(rule=>!rule?.model?.provider||!rule.model.id))throw new Error('每条路由规则都需要 model.provider 和 model.id')
  const levels=(input.thinkingLevels?.length?input.thinkingLevels:['off'])
  pi.registerVirtualModel({
    provider:input.provider,id:input.id,name:input.name,
    thinkingLevels:levels as never,
    ...(input.contextWindow?{contextWindow:input.contextWindow}:{}),
    ...(input.maxTokens?{maxTokens:input.maxTokens}:{}),
    route(request:ModelRouteRequest,ctx:ExtensionContext){
      const sticky=request.failed??request.previous
      // Continuations and retries stay on the model that handled the turn so the
      // prompt cache and thinking signatures survive.
      if(input.sticky!==false&&request.reason!=='user'&&sticky)return {model:sticky.model,thinkingLevel:(sticky.thinkingLevel??'medium') as never}
      const thinkingLevel=String(request.thinkingLevel??'off')
      const rule=input.rules.find(candidate=>routeMatches(candidate,String(request.reason),thinkingLevel,sticky?.model.id))
      if(!rule)throw new Error(`虚拟模型 ${input.provider}/${input.id} 没有匹配 ${request.reason}/${thinkingLevel} 的路由规则`)
      const model=ctx.modelRegistry.find(rule.model.provider,rule.model.id)
      if(!model)throw new Error(`虚拟模型 ${input.provider}/${input.id} 找不到物理模型 ${rule.model.provider}/${rule.model.id}`)
      return {model,thinkingLevel:(rule.model.thinkingLevel??'medium') as never}
    },
  })
  return {provider:input.provider,id:input.id}
}
export function reasoningDrop(message: { diagnostics?: readonly { type: string; details?: unknown }[] }) {
  for (const diagnostic of message.diagnostics ?? []) {
    const provider = diagnostic.type === 'openai_input_transformations' ? 'OpenAI' : diagnostic.type === 'anthropic_input_transformations' ? 'Anthropic' : undefined
    if (!provider) continue
    const transformations = (diagnostic.details as { transformations?: unknown } | undefined)?.transformations
    if (!Array.isArray(transformations)) continue
    const dropped = transformations.filter(item => item?.type === (provider === 'OpenAI' ? 'reasoning' : 'thinking_dropped'))
    if (dropped.length) return { provider, count: dropped.length, reasons: [...new Set(dropped.flatMap(item => typeof item.reason === 'string' ? [item.reason] : []))] }
  }
}

export function writeMediaFile(dataBase64:string,index:number,mimeType:string):string{
  mkdirSync(MEDIA_DIR,{recursive:true})
  const extension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as Record<string, string>)[mimeType] ?? 'img'
  const path=join(MEDIA_DIR,`image-${Date.now()}-${index+1}.${extension}`)
  writeFileSync(path,Buffer.from(dataBase64,'base64'))
  return path
}

/** 分类器能读的图片格式。JPEG 是两种扩展名。 */
const CLASSIFIER_IMAGE_MIME:Record<string,string>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'}
/** 一张图 40 MiB：System One 网关自己的上限比这低，这里的目的是别把整个进程读卡。 */
const CLASSIFIER_IMAGE_MAX_BYTES=40*1024*1024
/**
 * `gui-media` 的 `images`：data URL 或磁盘路径，统一成 `classify()` 要的 image block。
 * Pi 1.4 起支持图片的分类器（Jev 1.14、Clef Omni）可以「图文一起判断」，
 * 截图 + 一句问题就能跑，不必先让视觉模型把图描述成文字。
 */
export function readClassifierImages(entries:readonly string[]):{type:'image';data:string;mimeType:string}[]{
  return entries.map(entry=>{
    const inline=entry.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]*)$/i)
    if(inline)return {type:'image' as const,data:inline[2],mimeType:inline[1]}
    const path=entry.startsWith('file://')?fileURLToPath(entry):entry
    const mimeType=CLASSIFIER_IMAGE_MIME[extname(path).toLowerCase()]
    if(!mimeType)throw new Error(`分类器不支持这种图片：${path}（支持 png/jpg/webp/gif）`)
    const bytes=readFileSync(path)
    if(bytes.byteLength>CLASSIFIER_IMAGE_MAX_BYTES)throw new Error(`图片太大（${Math.round(bytes.byteLength/1024/1024)} MiB）：${path}`)
    return {type:'image' as const,data:bytes.toString('base64'),mimeType}
  })
}
/** The provider `gui-extension.ts` registers when nothing is configured.
 *
 * Ark speaks the plain OpenAI images endpoint. Pi ships only the OpenRouter
 * image API, so this is registered here as an extension provider and Pi resolves
 * the key from `auth.json` like it does for every other provider. */
export const ARK_IMAGE_PROVIDER={id:'volcengine',name:'火山方舟',baseUrl:'https://ark.cn-beijing.volces.com/api/v3'}
export const ARK_IMAGE_MODELS=[{id:'doubao-seedream-5-0-flash-260915',name:'Seedream 5.0 Flash'},{id:'doubao-seedream-5-0-260128',name:'Seedream 5.0 Lite'},{id:'doubao-seedream-4-5-251128',name:'Seedream 4.5'},{id:'doubao-seedream-4-0-20260415',name:'Seedream 4.0'}]
export const DEFAULT_IMAGE_RESOLUTION='2K'
/** Ark preset sizes per resolution and aspect ratio. The model picks the ratio
 * itself when no aspect is requested, so a bare resolution is also valid. */
export const ARK_IMAGE_SIZES:Record<string,Record<string,string>>={
  '1K':{'1:1':'1024x1024','4:3':'1152x864','3:4':'864x1152','16:9':'1280x720','9:16':'720x1280','3:2':'1248x832','2:3':'832x1248','21:9':'1512x648'},
  '2K':{'1:1':'2048x2048','4:3':'2304x1728','3:4':'1728x2304','16:9':'2848x1600','9:16':'1600x2848','3:2':'2496x1664','2:3':'1664x2496','21:9':'3136x1344'},
  '3K':{'1:1':'3072x3072','4:3':'3456x2592','3:4':'2592x3456','16:9':'4096x2304','9:16':'2304x4096','3:2':'3744x2496','2:3':'2496x3744','21:9':'4704x2016'},
  '4K':{'1:1':'4096x4096','4:3':'4704x3520','3:4':'3520x4704','16:9':'5504x3040','9:16':'3040x5504','3:2':'4992x3328','2:3':'3328x4992','21:9':'6240x2656'},
}

/**
 * Everything the image tool runs against, after the stored config is merged over
 * the built-in Ark defaults.
 *
 * Pi's own provider config cannot describe an image model at all — its model
 * schema has no `type` discriminant — so the endpoint, its models and its size
 * presets are stored in `~/.pi/agent/image.json` (`src-tauri/src/image_config.rs`
 * validates and writes it) and merged here. Every key of that file is optional,
 * which is what makes an unconfigured install behave exactly as it did before
 * the file could name a provider.
 */
/**
 * 一种生成能力的规格。参数项的值可以不是字面量，而是「从哪来」：
 * `sizes` 取该模型自己的尺寸表，`catalog` 取该 kind 的模型列表。
 */
export type MediaParamSpec={
  from?:'sizes'|'catalog'
  type?:'string'|'integer'|'number'|'boolean'
  enum?:string[]
  min?:number
  max?:number
  default?:unknown
  description?:string
}

export type MediaKindSpec={
  label?:string
  /** 设置里关掉的能力不注册工具。**缺省是开** —— 老配置没有这个键。 */
  enabled:boolean
  /** 调用怎么发，不是生成什么。`sync` 直接回字节；`async-task` 起任务再轮询。 */
  recipe:'sync'|'async-task'
  output?:{ext?:string;dir?:string}
  params:Record<string,MediaParamSpec>
}

export type ImageSettings={
  provider:{id:string;name:string;baseUrl:string}
  models:{
    id:string
    name?:string
    /** 这个模型自己的尺寸表。缺省退回全局 `sizes` —— 「不同模型不一样」落在数据上。 */
    sizes?:Record<string,Record<string,string>>
    /** 这个模型自己的额外参数。端点没有「参数 schema」这个概念，所以只能配。 */
    params?:Record<string,MediaParamSpec>
    /** 端点说的能力（`task_type`）：TextToImage / ImageToImage / … */
    taskTypes?:string[]
    /** 端点说的状态：Retiring / Shutdown。Shutdown 的不进工具 schema。 */
    status?:string
  }[]
  sizes:Record<string,Record<string,string>>
  defaults:{model?:string;resolution:string;aspect?:string}
  /** 能力表。缺省时退回内置的 `image` 一条，所以老配置行为不变。 */
  kinds:Record<string,MediaKindSpec>
}

const isProviderId=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9._-]{1,64}$/.test(value)
const isUrl=(value:unknown):value is string=>typeof value==='string'&&/^https?:\/\/[^\s]+$/.test(value)
const text=(value:unknown):string|undefined=>typeof value==='string'&&value.trim()?value.trim():undefined

/**
 * Resolve what the tool runs against. Pure, so the merge is testable without a
 * file, a provider or a network.
 *
 * The forgiving parts are deliberate. A default that names a model the list no
 * longer has is dropped rather than kept and failed on at generation time: the
 * config is edited by hand as well as by a form, and a stale default is a
 * smaller problem than an error in the middle of a request.
 */
function parseStringArray(value:unknown):string[]|undefined{
  if(!Array.isArray(value))return undefined
  const items=value.filter((item):item is string=>typeof item==='string')
  return items.length?items:undefined
}

/** 尺寸表：`{ "2K": { "16:9": "2848x1600" } }`。空表返回 `{}`，调用方决定退回什么。 */
function parseSizes(value:unknown):Record<string,Record<string,string>>{
  if(!value||typeof value!=='object')return {}
  const out:Record<string,Record<string,string>>={}
  for(const [resolution,aspects] of Object.entries(value as Record<string,unknown>)){
    if(!aspects||typeof aspects!=='object')continue
    const map:Record<string,string>={}
    for(const [aspect,size] of Object.entries(aspects as Record<string,unknown>)){
      const value=text(size)
      if(value)map[aspect]=value
    }
    if(Object.keys(map).length)out[resolution]=map
  }
  return out
}

function parseParams(value:unknown):Record<string,MediaParamSpec>{
  if(!value||typeof value!=='object')return {}
  const out:Record<string,MediaParamSpec>={}
  for(const [name,item] of Object.entries(value as Record<string,unknown>)){
    if(!item||typeof item!=='object')continue
    const raw=item as Record<string,unknown>
    const clean:MediaParamSpec={}
    if(raw.from==='sizes'||raw.from==='catalog')clean.from=raw.from
    if(['string','integer','number','boolean'].includes(String(raw.type)))clean.type=raw.type as MediaParamSpec['type']
    const values=parseStringArray(raw.enum)
    if(values)clean.enum=values
    if(typeof raw.min==='number')clean.min=raw.min
    if(typeof raw.max==='number')clean.max=raw.max
    if('default' in raw)clean.default=raw.default
    if(typeof raw.description==='string')clean.description=raw.description
    out[name]=clean
  }
  return out
}

export function resolveImageSettings(stored:unknown):ImageSettings{
  const raw=(stored&&typeof stored==='object'?stored:{}) as Record<string,unknown>
  const provider=(raw.provider&&typeof raw.provider==='object'?raw.provider:{}) as Record<string,unknown>
  const defaults=(raw.defaults&&typeof raw.defaults==='object'?raw.defaults:{}) as Record<string,unknown>
  const models:ImageSettings['models']=Array.isArray(raw.models)
    ? raw.models.flatMap((entry)=>{
        const item=(entry&&typeof entry==='object'?entry:{}) as Record<string,unknown>
        const id=text(item.id)
        if(!id)return []
        const own=parseSizes(item.sizes)
        const params=parseParams(item.params)
        const taskTypes=parseStringArray(item.taskTypes)
        const status=text(item.status)
        return [{
          id,
          ...(text(item.name)?{name:text(item.name)}:{}),
          ...(Object.keys(own).length?{sizes:own}:{}),
          ...(Object.keys(params).length?{params}:{}),
          ...(taskTypes?{taskTypes}:{}),
          ...(status?{status}:{}),
        }]
      })
    : []
  const parsedKinds=parseKinds(raw.kinds)
  const sizes=parseSizes(raw.sizes)
  const effective:ImageSettings={
    provider:{
      id:isProviderId(provider.id)?provider.id:ARK_IMAGE_PROVIDER.id,
      name:text(provider.name)??ARK_IMAGE_PROVIDER.name,
      baseUrl:(isUrl(provider.baseUrl)?provider.baseUrl:ARK_IMAGE_PROVIDER.baseUrl).replace(/\/+$/,''),
    },
    models:models.length?models:ARK_IMAGE_MODELS,
    sizes:Object.keys(sizes).length?sizes:ARK_IMAGE_SIZES,
    defaults:{resolution:DEFAULT_IMAGE_RESOLUTION},
    kinds:Object.keys(parsedKinds).length?parsedKinds:BUILTIN_KINDS,
  }
  // The flat keys are what this file held before it could name a provider, and
  // what the settings page wrote until it grew the nested form. Nested wins.
  const wantedModel=text(defaults.model)??text(raw.model)
  const wantedResolution=text(defaults.resolution)??text(raw.resolution)
  const wantedAspect=text(defaults.aspect)??text(raw.aspect)
  if(wantedModel&&effective.models.some(model=>model.id===wantedModel))effective.defaults.model=wantedModel
  // 默认值必须落在**默认模型**的表里，不是全局表里 —— 换到一个分辨率更少的模型之后
  // 原来的默认值会变成非法的，留着它就等于每次调用都报错。
  //
  // 顺序是这整段的关键：取表和收敛都必须在 `defaults.model` 定下来**之后**。早一步
  // 读到的就是全局表，于是收敛看着通过、其实一次都没生效。
  const table=paramsFor(effective,'image',effective.defaults.model)
  const resolutions=Object.keys(table)
  const resolution=resolutions.includes(wantedResolution??'')?wantedResolution!:(resolutions.includes(DEFAULT_IMAGE_RESOLUTION)?DEFAULT_IMAGE_RESOLUTION:resolutions[0]!)
  effective.defaults.resolution=resolution
  if(wantedAspect&&Object.hasOwn(table[resolution]??{},wantedAspect))effective.defaults.aspect=wantedAspect
  return effective
}

/** 没配 `kinds` 时的内置能力表 —— 一条，和这个功能只有图片时的行为逐字一致。 */
export const BUILTIN_KINDS:Record<string,MediaKindSpec>={
  image:{
    label:'图片',
    enabled:true,
    recipe:'sync',
    output:{ext:'png',dir:'orbit-media'},
    params:{
      model:{from:'catalog',default:''},
      resolution:{from:'sizes',default:DEFAULT_IMAGE_RESOLUTION},
      aspect:{from:'sizes',default:''},
    },
  },
}

const RECIPES=['sync','async-task'] as const

function parseKinds(value:unknown):Record<string,MediaKindSpec>{
  if(!value||typeof value!=='object')return {}
  const out:Record<string,MediaKindSpec>={}
  for(const [kind,raw] of Object.entries(value as Record<string,unknown>)){
    if(!raw||typeof raw!=='object')continue
    const spec=raw as Record<string,unknown>
    const recipe=typeof spec.recipe==='string'&&(RECIPES as readonly string[]).includes(spec.recipe)
      ? spec.recipe as MediaKindSpec['recipe']
      : null
    if(!recipe)continue
    const params:Record<string,MediaParamSpec>={}
    if(spec.params&&typeof spec.params==='object'){
      for(const [name,item] of Object.entries(spec.params as Record<string,unknown>)){
        if(!item||typeof item!=='object')continue
        const raw=item as Record<string,unknown>
        const clean:MediaParamSpec={}
        if(raw.from==='sizes'||raw.from==='catalog')clean.from=raw.from
        if(['string','integer','number','boolean'].includes(String(raw.type)))clean.type=raw.type as MediaParamSpec['type']
        if(Array.isArray(raw.enum))clean.enum=raw.enum.filter((v):v is string=>typeof v==='string')
        if(typeof raw.min==='number')clean.min=raw.min
        if(typeof raw.max==='number')clean.max=raw.max
        if('default' in raw)clean.default=raw.default
        if(typeof raw.description==='string')clean.description=raw.description
        params[name]=clean
      }
    }
    const output=spec.output&&typeof spec.output==='object'?spec.output as Record<string,unknown>:{}
    out[kind]={
      ...(typeof spec.label==='string'&&spec.label.trim()?{label:spec.label.trim()}:{}),
      enabled:spec.enabled===undefined?true:spec.enabled!==false,
      recipe,
      ...(typeof output.ext==='string'||typeof output.dir==='string'
        ?{output:{...(typeof output.ext==='string'?{ext:output.ext}:{}),...(typeof output.dir==='string'?{dir:output.dir}:{})}}
        :{}),
      params,
    }
  }
  return out
}

const IMAGE_CONFIG_PATH=join(AGENT_DIR,'image.json')
/** Preferences written by 设置 → Pi 1.0 能力 → 图片模型. */
function readImageSettings():ImageSettings{
  try{return resolveImageSettings(JSON.parse(readFileSync(IMAGE_CONFIG_PATH,'utf8')))}
  catch{return resolveImageSettings(null)}
}

/** Ark takes reference images as lowercase data URLs, up to 14 per request. */
const REFERENCE_MIME:Record<string,string>={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp'}
const REFERENCE_MAX_BYTES=10*1024*1024
function referenceImage(path:string,cwd:string){
  const file=resolve(cwd,path)
  const mimeType=REFERENCE_MIME[extname(file).slice(1).toLowerCase()]
  if(!mimeType)throw new Error(`参考图只支持 PNG / JPEG / WebP：${path}`)
  const bytes=readFileSync(file)
  if(bytes.byteLength>REFERENCE_MAX_BYTES)throw new Error(`参考图超过 10MB：${path}`)
  return {type:'image' as const,data:bytes.toString('base64'),mimeType}
}

/**
 * The one request an OpenAI-images endpoint is asked for.
 *
 * Pure, and that is the point: the URL, the body and how a reference image rides
 * along are the parts that fail silently against a new endpoint, so they are
 * pinned by tests instead of only exercised by a real call.
 */
export function imageGenerationRequest(settings:ImageSettings,id:string,parts:{type:string;text?:string;data?:string;mimeType?:string}[],size:unknown){
  const prompt=parts.filter(part=>part.type==='text').map(part=>part.text??'').join('\n').trim()
  // Reference images ride along as data URLs; the endpoint reads them as the
  // source image, which is what makes image-to-image work instead of plain
  // text-to-image.
  const image=parts.filter(part=>part.type==='image'&&part.data).map(part=>`data:${part.mimeType};base64,${part.data}`)
  const body:Record<string,unknown>={model:id,prompt,response_format:'b64_json',size:typeof size==='string'&&size?size:settings.defaults.resolution,watermark:false}
  if(image.length)body.image=image
  return {url:`${settings.provider.baseUrl}/images/generations`,body}
}

async function generateImages(model:any,context:any,options:any){
  // The model carries the endpoint Pi composed for it; the setting is the
  // fallback for a call that reaches us without one.
  const settings=readImageSettings()
  const withModel:ImageSettings=typeof model?.baseUrl==='string'&&model.baseUrl?{...settings,provider:{...settings.provider,baseUrl:model.baseUrl.replace(/\/+$/,'')}}:settings
  const {url,body}=imageGenerationRequest(withModel,model.id,context?.input??[],options?.metadata?.size)
  const response=await (options?.fetch??fetch)(url,{
    method:'POST',
    headers:{Authorization:`Bearer ${options?.apiKey}`,'Content-Type':'application/json'},
    body:JSON.stringify(body),
    signal:options?.signal,
  })
  const payload=await response.json() as {data?:{b64_json:string;output_format:string}[];error?:{message?:string}}
  if(!response.ok)throw new Error(payload?.error?.message??`图片端点返回 ${response.status}`)
  const first=payload.data?.[0]
  if(!first?.b64_json)throw new Error('图片端点没有返回图片数据')
  const mimeType=first.output_format==='png'?'image/png':'image/jpeg'
  return {api:model.api,provider:model.provider,model:model.id,output:[{type:'image',data:first.b64_json,mimeType}],stopReason:'stop',timestamp:Date.now()}
}

/** The resolution and aspect choices the settings page offers.
 *
 * Reported from the same resolved settings the tool uses, so the page can never
 * offer a resolution the endpoint has no preset for.
 */
/**
 * 一个 kind 在某个模型上的尺寸表。
 *
 * 「不同模型不一样」落地的唯一地方：模型自己有就用自己的，没有就退回全局。
 * `kind` 目前只用来找 `kinds[kind].params` 里 `from:'sizes'` 的项 —— 也就是说
 * **哪种能力用尺寸表是数据说的**，不是这个函数知道的。
 */
export function paramsFor(settings:ImageSettings,kind:string,modelId?:string):Record<string,Record<string,string>>{
  const spec=settings.kinds[kind]
  const usesSizes=spec?Object.values(spec.params).some(param=>param.from==='sizes'):true
  if(!usesSizes)return {}
  const model=modelId?settings.models.find(entry=>entry.id===modelId):undefined
  return model?.sizes&&Object.keys(model.sizes).length?model.sizes:settings.sizes
}

/** 端点说已下线的模型不进工具 schema —— 让模型去选一个调不通的东西是纯损失。 */
function liveModels(settings:ImageSettings){
  const live=settings.models.filter(model=>model.status!=='Shutdown')
  return live.length?live:settings.models
}

/** 这个模型能不能吃参考图。端点没说（取不到 task_type）时按「能」处理：少一个能力
 * 比多一个明确报错的参数更糟。 */
function supportsReference(model?:ImageSettings['models'][number]){
  if(!model?.taskTypes?.length)return true
  return model.taskTypes.some(task=>task==='ImageToImage'||task==='MultimodalToImage'||task==='ImageEditing')
}

/**
 * 一个 kind 在某个模型上的选项。设置页的下拉和工具 schema 共用这一处 —— 所以页面
 * 不可能提供一个端点没有的档位，工具也不可能。
 */
export function optionsFor(settings:ImageSettings,kind:string,modelId?:string){
  const sizes=paramsFor(settings,kind,modelId)
  const resolutions=Object.keys(sizes)
  return {resolutions,aspects:[...new Set(resolutions.flatMap(resolution=>Object.keys(sizes[resolution]??{})))]}
}

/** 兼容旧调用点：默认模型自己的表，不再是全局表。 */
export function imageOptionsFromSettings(settings:ImageSettings=readImageSettings()){
  return optionsFor(settings,'image',settings.defaults.model)
}

function paramHint(model:ImageSettings['models'][number]|undefined,spec:MediaKindSpec){
  const names=Object.keys(model?.params??{}).length?model!.params!:spec.params
  const entries=Object.entries(names??{})
  if(!entries.length)return ''
  return `该模型还支持 options：${entries.map(([key,item])=>{
    const shape=item.enum?item.enum.join('|'):(item.type??'string')
    const range=item.min!==undefined||item.max!==undefined?`（${item.min??''}~${item.max??''}）`:''
    return `${key}: ${shape}${range}${item.description?` — ${item.description}`:''}`
  }).join('；')}。`
}

/**
 * The tool schema for one capability, built from whatever the config resolved to.
 *
 * 一个工具只能有一个扁平 schema —— 模型间差异无法用条件 schema 表达（`oneOf` /
 * `if-then` 在 OpenAI strict mode 被直接拒）。所以这里的取舍是：**schema 按当前默认
 * 模型生成**（常见路径精确），而显式换模型时由 `execute` 按那个模型校验并明确报错。
 *
 * 函数名里没有 "image"：它只认 `kind`。
 */
export function toolSchemaFor(settings:ImageSettings,kind:string){
  const spec=settings.kinds[kind]
  if(!spec)throw new Error(`没有这种能力：${kind}`)
  const models=liveModels(settings)
  const target=settings.defaults.model??models[0]?.id
  const model=models.find(entry=>entry.id===target)??models[0]
  const usesCatalog=Object.values(spec.params).some(param=>param.from==='catalog')
  const usesSizes=Object.values(spec.params).some(param=>param.from==='sizes')
  const {resolutions,aspects}=optionsFor(settings,kind,model?.id)
  const properties:Record<string,unknown>={}
  for(const [name,param] of Object.entries(spec.params)){
    if(name==='model'&&usesCatalog){
      properties.model={type:'string',enum:models.map(entry=>entry.id),description:`可选模型 id，默认 ${model?.id??''}。换模型后其余选项会随之变化。`}
      continue
    }
    if((name==='resolution'||name==='aspect')&&usesSizes){
      const table=name==='resolution'?resolutions:aspects
      properties[name]={type:'string',enum:table,description:`${name==='resolution'?'分辨率':'画幅比例'}，默认 ${param.default??''}。仅当前模型支持的档位。`}
      continue
    }
    if(param.enum)properties[name]={type:'string',enum:param.enum,...(param.description?{description:param.description}:{})}
    else if(param.type)properties[name]={type:param.type==='integer'?'number':param.type,...(param.description?{description:param.description}:{})}
  }
  const canReference=supportsReference(model)
  if(canReference)properties.references={type:'array',items:{type:'string'},minItems:1,maxItems:14,description:'可选：本地参考图路径（相对项目或绝对路径，最多 14 张）。传了就按参考图生成/修改。'}
  return {
    type:'object',
    properties:{
      prompt:{type:'string',description:spec.label?`${spec.label}描述，越具体越好。`:'描述，越具体越好。'},
      ...properties,
      ...(paramHint(model,spec)?{options:{type:'object',additionalProperties:true,description:`模型专属参数。${paramHint(model,spec)}`}}:{}),
    },
    required:['prompt'],
    additionalProperties:false,
  } as const
}

/** 一个参数值是否符合它声明的形状。返回错误文案，或 `null` 表示通过。 */
function checkParam(name:string,value:unknown,spec:MediaParamSpec):string|null{
  if(spec.enum&&!spec.enum.includes(String(value)))return `参数 ${name} 只能是 ${spec.enum.join(' / ')}，收到 ${JSON.stringify(value)}`
  if(spec.type==='integer'&&!Number.isInteger(value))return `参数 ${name} 必须是整数，收到 ${JSON.stringify(value)}`
  if(spec.type==='number'&&typeof value!=='number')return `参数 ${name} 必须是数字，收到 ${JSON.stringify(value)}`
  if(spec.type==='boolean'&&typeof value!=='boolean')return `参数 ${name} 必须是布尔值，收到 ${JSON.stringify(value)}`
  if(spec.type==='string'&&typeof value!=='string')return `参数 ${name} 必须是字符串，收到 ${JSON.stringify(value)}`
  if(typeof value==='number'){
    if(spec.min!==undefined&&value<spec.min)return `参数 ${name} 不能小于 ${spec.min}`
    if(spec.max!==undefined&&value>spec.max)return `参数 ${name} 不能大于 ${spec.max}`
  }
  return null
}

/**
 * 按「实际要用的那个模型」校验，而不是按 schema 生成时用的那个。
 *
 * 这是这一层存在的全部理由：schema 是启动时按默认模型算的，而一次调用可以从
 * `model` 参数换到另一个模型。以前这些情况会**静默兜底**（尺寸查不到就退回分辨率
 * 名，用户拿到一张画幅不对的图且不知道为什么）；现在它们明确报错。
 */
export function validateCall(settings:ImageSettings,kind:string,modelId:string,input:{resolution?:string;aspect?:string;options?:Record<string,unknown>}){
  const model=settings.models.find(entry=>entry.id===modelId)
  if(!model)return `配置里没有模型 ${modelId}`
  const sizes=paramsFor(settings,kind,modelId)
  const resolutions=Object.keys(sizes)
  if(input.resolution&&!resolutions.includes(input.resolution)){
    return `模型 ${modelId} 不支持分辨率 ${input.resolution}。支持：${resolutions.join(' / ')||'（无）'}`
  }
  const resolution=input.resolution??settings.defaults.resolution
  const aspect=input.aspect&&input.aspect!==''?input.aspect:undefined
  if(aspect&&!Object.hasOwn(sizes[resolution]??{},aspect)){
    return `模型 ${modelId} 在 ${resolution} 下不支持画幅 ${aspect}。支持：${Object.keys(sizes[resolution]??{}).join(' / ')||'（无）'}`
  }
  // 两种 params 是两个不同的东西，校验要看合并后的：
  //   kinds.<kind>.params  这种能力**要**什么（接口）
  //   models[].params      这个模型**额外**支持什么，并覆盖接口上的默认约束
  // 只看模型那份，`duration` 这种「能力要的」会被误判成「模型不支持」。
  const declared={...(settings.kinds[kind]?.params??{}),...(model.params??{})}
  for(const [key,value] of Object.entries(input.options??{})){
    if(value===undefined)continue
    const spec=declared[key]
    if(!spec)return `模型 ${modelId} 不支持参数 ${key}。支持：${Object.keys(declared).join(' / ')||'（无）'}`
    const problem=checkParam(key,value,spec)
    if(problem)return problem
  }
  return null
}

const MODELS_CONFIG_PATH=join(AGENT_DIR,'models.json')
const AUTH_CONFIG_PATH=join(AGENT_DIR,'auth.json')
const WEB_SEARCH_CONFIG_PATH=join(AGENT_DIR,'web-search.json')
const REQUEST_BUDGET_CONFIG_PATH=join(AGENT_DIR,'request-budget.json')

function readJsonFile(path:string):unknown{
  try{return JSON.parse(readFileSync(path,'utf8'))}catch{return null}
}

function readWebSearchSettings(){return resolveWebSearchSettings(readJsonFile(WEB_SEARCH_CONFIG_PATH))}

/**
 * 请求体预算：文件在就是用户说了算，文件不在就听模型目录自己声明的
 * `inputLimits.maxRequestBytes`，再不然用内置默认值（见 request-budget.ts）。
 */
function readRequestBudgetSettings(modelLimitBytes?:number){return resolveRequestBudgetSettings(readJsonFile(REQUEST_BUDGET_CONFIG_PATH),modelLimitBytes)}

/**
 * 每一个「值得问一次它有没有出图模型」的 provider。
 *
 * 从 Pi 自己的配置里读，因为那是 provider 的唯一真相 —— `image.json` 只描述默认那一个。
 * 你说的「Tare 里那 5 个图片模型」，它们之所以现在看不见，就是因为 `Tare` 从没被注册成
 * 一个 image 类型的 provider；而 `models.json` 里有它。
 *
 * `hasKey` 决定要不要问：没有凭据的 provider，`/models` 只会回 401，白跑一趟还可能
 * 拖慢启动。凭据本身不读出来（`auth.json` 只用来判断存在），因为它由 Pi 在请求时解。
 *
 * 纯函数，所以 provider 列表可以拿真实配置直接钉。
 */
export function imageProvidersFrom(modelsConfig:unknown,authConfig:unknown){
  const models=(modelsConfig&&typeof modelsConfig==='object'?modelsConfig:{}) as Record<string,unknown>
  const providers=(models.providers&&typeof models.providers==='object'?models.providers:{}) as Record<string,unknown>
  const auth=(authConfig&&typeof authConfig==='object'?authConfig:{}) as Record<string,unknown>
  const baseUrlOf=(entry:unknown)=>(entry&&typeof entry==='object'?(entry as Record<string,unknown>).baseUrl:undefined)
  const out:{id:string;name?:string;baseUrl?:string;api?:string;hasKey:boolean}[]=[]
  for(const [id,entry] of Object.entries(providers)){
    if(!isProviderId(id))continue
    const url=baseUrlOf(entry)
    // 没有 baseUrl 就没有可问的端点；Pi 自己的内置 provider 不在这个文件里。
    if(!isUrl(url))continue
    const key=id.trim().toLowerCase()
    const hasKey=Object.keys(auth).some(name=>name.trim().toLowerCase()===key)
    const spec=(entry&&typeof entry==='object'?entry:{}) as Record<string,unknown>
    out.push({
      id,
      ...(text(spec.name)?{name:text(spec.name)}:{}),
      baseUrl:url.replace(/\/+$/,''),
      ...(text(spec.api)?{api:text(spec.api)}:{}),
      hasKey,
    })
  }
  return out.sort((left,right)=>left.id.localeCompare(right.id))
}

/**
 * `auth.json` 里某个 provider 的 key。
 *
 * 只在这一个地方读出来，而且只交给 `registerProvider` —— 它留在磁盘和 Pi 进程之间，
 * 不进前端、不进工具 schema、不进日志。同样的规矩见 `image_config.rs` 的注释。
 */
export function providerApiKey(authConfig:unknown,id:string):string|undefined{
  const auth=(authConfig&&typeof authConfig==='object'?authConfig:{}) as Record<string,unknown>
  const wanted=id.trim().toLowerCase()
  for(const [name,entry] of Object.entries(auth)){
    if(name.trim().toLowerCase()!==wanted)continue
    if(!entry||typeof entry!=='object')continue
    const spec=entry as Record<string,unknown>
    const key=text(spec.key)??text(spec.apiKey)??text(spec.value)
    if(key)return key
  }
  return undefined
}

/**
 * 问一个 provider 有没有出图模型。
 *
 * 探不通就是空数组，不抛：一个 provider 挂了（没有 `/models`、key 过期、离线）不该让
 * 其余 provider 一个都注册不上。这是启动路径，宁可少一个能力也不能卡住。
 */
export async function discoverImageModels(
  provider:{id:string;baseUrl?:string},
  key:string|undefined,
  signal:AbortSignal|undefined,
  fetchImpl:typeof fetch=fetch,
){
  if(!key||!provider.baseUrl)return []
  try{
    const response=await fetchImpl(`${provider.baseUrl}/models`,{
      headers:{Authorization:`Bearer ${key}`},
      signal,
    })
    if(!response.ok)return []
    const payload=await response.json() as {data?:unknown[]}
    return imageModelsFromCatalog(Array.isArray(payload?.data)?payload.data:[],`${provider.id}-images`)
  }catch{
    return []
  }
}

/**
 * 从端点自己的模型目录里挑出「输出图片」的那些，并转成 Pi 的模型条目。
 *
 * 判据按可靠性排序，因为不同家给的东西不一样：
 *   1. `modalities.output_modalities` —— Ark 和 OpenRouter 都有，最准
 *   2. 顶层的 `output_modalities` —— 有些中转站这么给
 *   3. `domain === 'ImageGeneration'` —— Ark 的分类字段
 * 三者都没有就**不收**。按模型 id 猜（`-image`、`gpt-image`）看着聪明，但它会把
 * 一个恰好叫这名字的对话模型收进来，而那种错误到调用时才暴露。
 *
 * `Shutdown` 的丢掉：`/models` 会把下线模型一起返回（Ark 那 135 条里只有 52 条在售），
 * 让它们进 schema 只是给模型多几个必然失败的选项。
 *
 * 纯函数：没有网络、没有文件，所以端点返回的形状可以直接拿真实目录来钉。
 */
export function imageModelsFromCatalog(items:unknown[],providerId:string){
  const output:unknown[]=[];
  const seen=new Set<string>();
  for(const item of items){
    if(!item||typeof item!=='object')continue
    const entry=item as Record<string,unknown>
    const id=text(entry.id)
    if(!id||seen.has(id))continue
    if(text(entry.status)==='Shutdown')continue
    const modalities=(entry.modalities&&typeof entry.modalities==='object'?entry.modalities:{}) as Record<string,unknown>
    const declared=parseStringArray(modalities.output_modalities)??parseStringArray(entry.output_modalities)
    const isImage=declared?declared.includes('image'):entry.domain==='ImageGeneration'
    if(!isImage)continue
    const inputs=parseStringArray(modalities.input_modalities)??parseStringArray(entry.input_modalities)??['text']
    seen.add(id)
    output.push({
      id,
      ...(text(entry.name)?{name:text(entry.name)}:{}),
      provider:providerId,
      type:'image' as const,
      api:'openai-images',
      input:(inputs.includes('image')?['text','image']:['text']) as ('text'|'image')[],
      output:['image'] as ('text'|'image')[],
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    })
  }
  return output;
}

/**
 * 注册每一种已配置的能力。**循环 `kinds`，函数里没有 "image" 这个字面量。**
 *
 * 所以「加视频」= 往配置里加一条 `kinds.video`。这也是为什么注册要放在一个循环里，
 * 而不是每个能力一个 `registerXxx`。
 */
export function imageGenerationOptions(aspectRatio?: string, size?: string) {
  if (aspectRatio !== undefined && (typeof aspectRatio !== 'string' || !/^[1-9]\d{0,2}:[1-9]\d{0,2}$/.test(aspectRatio))) {
    throw new Error('画幅比例需要类似 16:9 的值')
  }
  if (size !== undefined && (typeof size !== 'string' || !size.trim() || size.length > 32)) {
    throw new Error('需要有效的图片分辨率')
  }
  return { aspectRatio, size }
}

export function registerImages(pi:ExtensionAPI):void{
  const settings=readImageSettings()
  const models=liveModels(settings)
  pi.registerProvider(settings.provider.id,{
    name:settings.provider.name,
    baseUrl:settings.provider.baseUrl,
    api:'openai-images',
    authHeader:true,
    images:{'openai-images':{generateImages}},
    models:models.map(model=>({
      id:model.id,
      ...(model.name?{name:model.name}:{}),
      type:'image' as const,
      api:'openai-images',
      input:['text','image'] as ('text'|'image')[],
      output:['image'] as ('text'|'image')[],
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    })),
  })
  // 其余 provider：各自问一次它有没有出图模型。
  //
  // `image.json` 只描述默认那一个，所以「Tare 里那 5 个图片模型」看不见 —— 而 Tare 就
  // 在 `models.json` 里。这里把它（和其余每一个有凭据的）也注册成一个 image 类型的
  // provider，于是 `getModelsOfType('image')` 和工具 schema 的 model 枚举都会带上它们。
  //
  // 缓存一行都不用写：`refreshModels` 只负责在允许联网时返回列表，恢复 stored、离线
  // 门控、`publish({persist:{models,checkedAt}})` 落盘和 `signal` 取消都是 Pi 的。
  const authConfig=readJsonFile(AUTH_CONFIG_PATH)
  for(const provider of imageProvidersFrom(readJsonFile(MODELS_CONFIG_PATH),authConfig)){
    const key=providerApiKey(authConfig,provider.id)
    if(!key||!provider.baseUrl)continue
    const id=`${provider.id}-images`
    if(id===settings.provider.id)continue
    pi.registerProvider(id,{
      name:`${provider.name??provider.id} · 图片`,
      baseUrl:provider.baseUrl,
      apiKey:key,
      authHeader:true,
      api:'openai-images',
      images:{'openai-images':{generateImages}},
      models:[],
      async refreshModels(context){
        if(!context.allowNetwork||context.signal.aborted)return []
        return await discoverImageModels(provider,key,context.signal) as never
      },
    })
  }
  for(const [kind,spec] of Object.entries(settings.kinds)){
    // 关掉的能力**不注册工具** —— 于是它的 schema 和 guidelines 都不进提示。这正是
    // 「可以开启或者关闭」落地的地方：关掉之后模型不是「不推荐用它」，而是根本看不到它。
    //
    // 判断写成 `=== false` 而不是 `!spec.enabled`：缺省是**开**，所以只有显式的关闭才算
    // 关闭。写成取反的话，任何一个漏了 `enabled` 的来源（内置默认、手写的配置）都会静默
    // 变成「全部关掉」—— 而那等于整个功能消失，且不报错。
    if(spec.enabled===false)continue
    if(!models.length)continue
    const schema = toolSchemaFor(settings, kind)
    const parameters = kind === 'image' ? {
      ...schema,
      properties: {
        ...schema.properties,
        provider: { type: 'string', enum: ['openrouter', 'radius'], description: '可选 Pi 内置图片提供商。省略时使用已配置的图片端点。指定后 model 需使用该提供商的模型 ID。' },
        model: { type: 'string', description: `${schema.properties.model?.description ?? ''} 指定图片提供商时使用其目录中的 ID。` },
        resolution: { type: 'string', description: '图片分辨率。按所选模型支持的值传入。' },
        aspect: { type: 'string', description: '图片画幅比例，例如 16:9。按所选模型支持的值传入。' },
      },
    } : schema
    pi.registerTool({
      name:`generate_${kind}`,
      label:`生成${spec.label??kind}`,
      description:`用 ${settings.provider.name} 生成${spec.label??kind}，并把结果直接返回给用户。传 references 时按参考图生成。`,
      promptGuidelines:[`用户要求${spec.label??kind}、插画、海报、图标、配图时，直接用 generate_${kind} 并传入详细的 prompt；不要为此使用 codemode。`,`换 model 前先看该模型支持的参数；传了它不支持的组合会明确报错，不要重试同一个组合。`],
      parameters,
      async execute(_toolCallId:string,params:unknown,signal:AbortSignal|undefined,_onUpdate:unknown,ctx:ExtensionContext){
        const input=params as {prompt:string;provider?:string;model?:string;resolution?:string;aspect?:string;references?:string[];options?:Record<string,unknown>}
        if(spec.recipe!=='sync')throw new Error(`能力 ${kind} 用的是 ${spec.recipe} 调用，其实现尚未接入`)
        const effective=readImageSettings()
        const available=await ctx.modelRegistry.getAvailableOfType('image')
        const upstream=kind==='image'&&(input.provider==='openrouter'||input.provider==='radius')
        const wanted=input.model??(upstream?undefined:effective.defaults.model)
        const model=available.find(candidate => (upstream ? candidate.provider===input.provider && (candidate.api==='openrouter-images'||candidate.api==='pi-image') : candidate.api==='openai-images') && (!wanted || candidate.id===wanted))
        if(!model)throw new Error(`没有可用的图片模型${wanted?` ${wanted}`:''}，请检查模型名称和凭据`)
        const references=input.references??[]
        if (references.length && !model.input.includes('image')) throw new Error(`${model.id} 不接受参考图`)
        const parts=[{type:'text' as const,text:input.prompt},...references.map(path=>referenceImage(path,ctx.cwd))]
        const aspect=input.aspect||undefined
        const resolution=input.resolution??(upstream?undefined:effective.defaults.resolution)
        let size: string | undefined
        if (upstream) {
          if (Object.keys(input.options??{}).length) throw new Error(`${model.provider} 仅接受该工具的分辨率和画幅参数`)
          size=resolution
        } else {
          const problem=validateCall(effective,kind,model.id,{resolution:input.resolution,aspect,options:input.options})
          if(problem)throw new Error(problem)
          size=aspect?paramsFor(effective,kind,model.id)[resolution!]?.[aspect]:resolution
        }
        const options=upstream?imageGenerationOptions(aspect,size):{metadata:{size}}
        const result=await ctx.modelRegistry.generateImages(model,{input:parts},{signal,...options})
        if(result.stopReason!=='stop')throw new Error(result.errorMessage??'生成失败')
        const images=result.output.filter(part=>part.type==='image' && 'data' in part)
        if(!images.length)throw new Error('模型没有返回图片')
        const paths=images.map((part,index)=>writeMediaFile(part.data,index,part.mimeType))
        return {
          content:[...images,{type:'text' as const,text:`已生成 ${paths.length} 张图片：${paths.join('、')}`}],
          details:{kind,model:`${model.provider}/${model.id}`,prompt:input.prompt,resolution,aspect:aspect??null,size,paths,references,usage:result.usage??null,options:input.options??null},
        }
      },
    })
  }
}

/**
 * 这一次为什么被略去。张数上限是常态（每轮都会命中），体积预算不是；把理由说成一句
 * 话，用户才知道该调哪个开关。
 */
const TODO_STATUSES=new Set(['pending','in_progress','completed','cancelled'])
function normalizeTodos(params:unknown):{content:string;status:string}[]{
  const todos=(params as {todos?:unknown})?.todos
  if(!Array.isArray(todos))throw new Error('todowrite 需要 todos 数组')
  return todos.flatMap(item=>{
    if(!item||typeof item!=='object')return []
    const record=item as {content?:unknown;status?:unknown}
    const content=typeof record.content==='string'?record.content.trim():''
    if(!content)return []
    const status=typeof record.status==='string'&&TODO_STATUSES.has(record.status)?record.status:'pending'
    return [{content,status}]
  })
}
function summarizeTodos(todos:{content:string;status:string}[]){
  if(!todos.length)return 'Todos cleared'
  const count=(status:string)=>todos.filter(todo=>todo.status===status).length
  const counts=[`${count('completed')}/${todos.length} completed`,...['in_progress','pending','cancelled'].flatMap(status=>count(status)?[`${count(status)} ${status.replace('_',' ')}`]:[])].join(', ')
  const active=todos.filter(todo=>todo.status==='in_progress').map(todo=>JSON.stringify(todo.content))
  return `Todos updated: ${counts}${active.length?`. In progress: ${active.join(', ')}`:''}`
}

function dropReason(settings:RequestBudgetSettings,result:{droppedByCount:number;droppedByBudget:number}):string{
  if(result.droppedByCount&&result.droppedByBudget)return `只保留最近 ${settings.maxImages} 张、且本次请求超出体积预算`
  if(result.droppedByCount)return `只保留最近 ${settings.maxImages} 张`
  return '本次请求超出体积预算'
}

export default async function (pi: ExtensionAPI) {
  let latestProviderToolChars: number | undefined
  // 富回答（Intelligent UI）：默认关，前端在会话模式同步时用 /gui-intelligent-ui-mode 推规范过来。
  const intelligentUi = createIntelligentUiMode()
  const subagents = registerSubagentTools(pi)
  registerLifecycleHooks(pi)
  registerGoalMode(pi, { hasRunningSubagents: subagents.hasRunning })
  registerWorkflowRunner(pi, {
    getRuntime: subagents.getRuntime,
    registerExternalRuntime: subagents.registerExternalRuntime,
  })
  registerOrchestratorRouter(pi)
  registerPlanMode(pi)
  registerWorkspace(pi)
  const sessionGuard = registerSessionGuard(pi)
  const channelContext = registerChannelContext(pi)
  registerDingtalkReply(pi)
  registerGitArchaeology(pi, { isReadOnly: () => sessionGuard.isReadOnly() })
  registerWorkspaceLearn(pi, { isDisabled: () => sessionGuard.isActive() || channelContext.isActive() })
  registerImages(pi)
  registerWebSearch(pi,{readConfig:readWebSearchSettings,authPath:AUTH_CONFIG_PATH})
  pi.on('before_provider_request',event=>{latestProviderToolChars=providerToolChars(event.payload)})
  // 请求体预算。图片是**按历史累积**的：用户看到一张截图，模型收到的是这段对话里的每一张。
  // 单张有上限（Pi 的 inputLimits.images.resize），总量没有 —— 于是一个 51MB 的会话在
  // 第 19 次带图提问时被网关按 `413 Failed to buffer the request body` 拒了。这里按
  // 「新的先留、旧的先丢」裁到预算内，并且只改这一次调用（context 是 request-local 的，
  // 会话历史、界面里的图、磁盘上的 session 文件都不动）。
  let publishedBudget=''
  let announcedDrop=false
  let announcedOver=false
  pi.on('context',(event,ctx)=>{
    // AgentMessage 是个联合类型，落在 BashExecutionMessage 上没有 content；预算器只认
    // content，所以在结构类型上过一道。
    const settings=readRequestBudgetSettings(ctx.model?.inputLimits?.maxRequestBytes)
    const result=applyRequestBudget(event.messages as unknown as BudgetMessage[],settings)
    const summary=JSON.stringify({limitBytes:settings.maxRequestBytes,keepRecentImages:settings.keepRecentImages,maxImages:settings.maxImages,dropped:result.dropped,droppedByCount:result.droppedByCount,droppedByBudget:result.droppedByBudget,bytesBefore:result.bytesBefore,bytesAfter:result.bytesAfter,overLimit:result.overLimit})
    if(summary!==publishedBudget){publishedBudget=summary;ctx.ui.setStatus(REQUEST_BUDGET_STATUS,summary)}
    if(result.dropped&&!announcedDrop){
      announcedDrop=true
      ctx.ui.notify(`${dropReason(settings,result)}，已略去较早的 ${result.dropped} 张截图（历史还在，界面里的图不受影响）`,'info')
    }
    if(!result.dropped)announcedDrop=false
    // 裁完还超，是预算器救不了的那种超（非图片部分自己就超了，或最近几张图加起来就超了）。
    // 说出来，否则下一个报错是网关的 413，而用户看不到它和图片有关。
    if(result.overLimit&&!announcedOver){
      announcedOver=true
      ctx.ui.notify(`本次请求约 ${Math.round(result.bytesAfter/1024/1024)}MB，仍然超过 ${Math.round(settings.maxRequestBytes/1024/1024)}MB 的预算：图片已经不是超出的部分了，请压缩上下文或开新会话`,'warning')
    }
    if(!result.overLimit)announcedOver=false
    return result.dropped?{messages:result.messages as unknown as typeof event.messages}:undefined
  })
  // 搜索类工具的提示词引导：`grep` 激活后 pi 自己的「用 bash 搜索」规则会消失，
  // 这里再明确一次，手动关掉内置 grep 时也不至于退回 `grep -r`。
  // 所有提示词都写进 systemPromptOptions.sections：绝不返回 { systemPrompt }，
  // 否则 Pi 会设置 forceSystemPrompt，后续扩展的 section/guideline 全部被丢弃。
  // 搜索类工具的提示词引导：`grep` 激活后 pi 自己的「用 bash 搜索」规则会消失，
  // 这里再明确一次，手动关掉内置 grep 时也不至于退回 `grep -r`。
  pi.on('before_agent_start',event=>{
    event.systemPromptOptions.sections.fast_search=FAST_SEARCH_GUIDELINE
  })
  // 面向用户说话：覆盖开始、进展、阶段完成、长时间等待/委派、方案变化和最终结果，
  // steering 送达后先回应插话再继续。两条同属用户沟通，合并在一个独立 section。
  pi.on('before_agent_start',event=>{
    event.systemPromptOptions.sections.user_communication=[USER_COMMUNICATION_GUIDELINE,STEERING_GUIDELINE].join('\n')
  })
  // codemode 的每一行是「Run code + 标题」，标题是脚本的第一行注释：让模型写上它。
  pi.on('before_agent_start',event=>{addCodemodeTitleGuideline(event.systemPromptOptions)})
  // 今天的日期：每个 run 重新读一次（跑过午夜不会停留在昨天），同名 section 幂等覆盖。
  pi.on('before_agent_start',event=>{
    event.systemPromptOptions.sections[CURRENT_DATE_SECTION]=currentDateSection()
  })
  // 富回答规范：同属 sections，幂等覆盖；没开启就把同名段删掉（会话中途关掉时不残留）。
  pi.on('before_agent_start',event=>{intelligentUi.apply(event.systemPromptOptions.sections)})
  const { SettingsManager, detectCacheMiss } = await import(pathToFileURL(join(dirname(realpathSync(process.argv[1])),'index.js')).href) as typeof import('../../scripts/pi-runtime/index.ts')
  pi.on('message_end', (event, ctx) => {
    const { message } = event
    if (ctx.mode !== 'rpc' || message.role !== 'assistant' || ['error', 'aborted'].includes(message.stopReason)) return
    const notices = pi.getSettings().notices
    if (notices?.cacheMisses && detectCacheMiss) {
      const miss = detectCacheMiss(ctx.sessionManager.getEntries(), message, { getModel: (provider, id) => ctx.modelRegistry.find(provider, id) })
      if (miss && (miss.missedTokens >= 20_000 || miss.missedCost >= 0.1)) {
        const reason = miss.modelChanged ? '（切换模型后）' : miss.idleMs >= 300_000 ? `（空闲 ${Math.round(miss.idleMs / 60_000)} 分钟后）` : ''
        ctx.ui.notify(`缓存未命中${reason}：${miss.missedTokens.toLocaleString()} tokens 重新计费${miss.missedCost >= 0.01 ? `，约 $${miss.missedCost.toFixed(2)}` : ''}`, 'warning')
      }
    }
    if (!notices?.reasoningDrops) return
    const dropped = reasoningDrop(message)
    if (!dropped) return
    const previous = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'message' && entry.message.role === 'assistant')
    const previousDrop = previous?.type === 'message' && previous.message.role === 'assistant' ? reasoningDrop(previous.message) : undefined
    if (previousDrop?.provider === dropped.provider && previousDrop.count >= dropped.count) return
    ctx.ui.notify(`${dropped.provider} 丢弃了 ${dropped.count} 项历史推理内容${dropped.reasons.length ? `（${dropped.reasons.join('、')}）` : ''}`, 'warning')
  })
  const publishSummaryCost = (entry: { usage?: { totalTokens: number; cost: { total: number } } }, label: string, ctx: ExtensionContext) => {
    if (ctx.mode !== 'rpc' || !pi.getSettings().notices?.compactionCosts || !entry.usage) return
    const { totalTokens, cost } = entry.usage
    ctx.ui.notify(`${label}：${totalTokens.toLocaleString()} tokens，$${cost.total.toFixed(4)}`, 'info')
  }
  pi.on('session_compact', (event, ctx) => publishSummaryCost(event.compactionEntry, '上下文压缩', ctx))
  pi.on('session_tree', (event, ctx) => { if (event.summaryEntry) publishSummaryCost(event.summaryEntry, '分支摘要', ctx) })
  pi.registerCommand('gui-observe',{description:'GUI: observe session configuration',handler:async(_args,ctx)=>{
    const settings=SettingsManager.create(ctx.cwd,undefined,{projectTrusted:ctx.isProjectTrusted()})
    ctx.ui.setStatus('gui-runtime',JSON.stringify({compaction:settings.getCompactionSettings(),retry:settings.getRetrySettings(),providerRetry:settings.getProviderRetrySettings(),transport:settings.getTransport(),thinkingBudgets:settings.getThinkingBudgets(),projectTrusted:ctx.isProjectTrusted(),contextUsage:ctx.getContextUsage(),systemPrompt:ctx.getSystemPrompt(),breakdown:contextBreakdown(pi,latestProviderToolChars),scopedModels:ctx.scopedModels.map(item=>({model:item.model.id,provider:item.model.provider,thinkingLevel:item.thinkingLevel})),idle:ctx.isIdle(),pending:ctx.hasPendingMessages()}))
  }})
  const publishTools = (ctx: ExtensionCommandContext) => { const active=new Set(pi.getActiveTools()); ctx.ui.setStatus('gui-tools', JSON.stringify({
    active: pi.getActiveTools(),
    tools: pi.getAllTools().filter(tool=>!COMPUTER_USE_TOOLS.has(tool.name)).map((tool) => ({name:tool.name,description:tool.description,exposure:tool.exposure,namespace:tool.namespace?.name,active:active.has(tool.name)})),
  })) };
  const publishCapabilities = (ctx: ExtensionContext) => ctx.ui.setStatus(CAPABILITIES_STATUS, JSON.stringify(capabilities(pi,ctx)));
  const publishMcp = (ctx: ExtensionContext) => { const servers=collectMcpServers(pi); ctx.ui.setStatus(MCP_STATUS,JSON.stringify({servers})); return servers };
  const publishMedia = (ctx: ExtensionContext) => { const image=modelTypeInventory(ctx,'image'),classifier=modelTypeInventory(ctx,'classifier'); ctx.ui.setStatus(MEDIA_STATUS,JSON.stringify({image,classifier})); return {image,classifier} };
  registerComputerUseMode(pi, publishTools)
  registerBrowserUseMode(pi, publishTools)
  pi.registerCommand('gui-tools', {description:'GUI: list available tools',handler:async (_args: string,ctx: ExtensionCommandContext) => publishTools(ctx)});
  pi.registerCommand('gui-tools-set', {description:'GUI: change active tools',handler:async (args: string,ctx: ExtensionCommandContext) => {
    await ctx.waitForIdle(); const names=JSON.parse(args);
    if(!Array.isArray(names)||names.some((name:unknown)=>typeof name!=='string'))throw new Error('Expected tool names');
    pi.setActiveTools(applyGuiToolSelection(names,pi.getActiveTools()));publishTools(ctx);
  }});
  pi.registerCommand('gui-agent-mode',{description:'GUI: enable or disable dynamic child agents',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    const value=JSON.parse(args||'{}') as {enabled?:unknown};if(typeof value.enabled!=='boolean')throw new Error('Expected enabled boolean')
    const collaboration=new Set<string>(SUBAGENT_TOOL_NAMES),active=new Set(pi.getActiveTools())
    for(const name of collaboration){if(value.enabled)active.add(name);else active.delete(name)}
    pi.setActiveTools([...active]);ctx.ui.setStatus('gui-agent-mode',value.enabled?'enabled':'disabled');publishTools(ctx)
  }})
  pi.registerCommand('gui-intelligent-ui-mode',{description:'GUI: enable or disable Intelligent UI rich answers (spec comes from the app)',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    const value=JSON.parse(args||'{}') as {enabled?:unknown;spec?:unknown}
    const next=intelligentUi.set(value);ctx.ui.setStatus('gui-intelligent-ui-mode',next.enabled?'enabled':'disabled')
  }})
  pi.registerCommand('gui-tree', {description:'GUI: navigate a session branch',handler:async (args: string,ctx: ExtensionCommandContext) => {
    await ctx.waitForIdle();const target=JSON.parse(args);const result=await ctx.navigateTree(target.id,{summarize:target.summarize ?? false,customInstructions:target.customInstructions,replaceInstructions:target.replaceInstructions,label:target.label});
    if(result.cancelled)ctx.ui.notify('扩展取消了分支切换','warning');
    if(result.editorText)ctx.ui.setEditorText(result.editorText);
  }});
  // 产物：一份文档，或者一页能跑的 HTML。
  //
  // 它是**工具**，不是斜杠命令：用户说的是「做一页看板」，不是「请执行
  // /gui-artifact 并传入 JSON」。手打 JSON 既不可发现也容易断在半截——这也正是
  // 内容该由模型产出、由工具接收的原因。
  //
  // 落库在 app 侧（`artifacts_upsert`）：这里只把内容发布到 status，
  // 同一个 id 再发一次就是更新，所以迭代同一页是安全的。
  const publishArtifact=(value:{id?:string;kind?:'document'|'html';title?:string;body?:string})=>{
    const kind=value.kind??'document'
    const body=value.body??''
    if(!body.trim())throw new Error('产物需要 body')
    const id=(value.id??`artifact-${Date.now().toString(36)}`).replace(/[^A-Za-z0-9_-]/g,'-')
    const title=value.title?.trim()||(kind==='html'?'未命名页面':'未命名文档')
    return {id,kind,title,body}
  }
  // OpenCode 的 todowrite：计划不落库，最近一次调用的完整列表就是当前计划。没有 todoread。
  pi.registerTool({
    name:'todowrite',
    label:'更新任务',
    description:'Create and update a todo list for the current session. The user sees it as your working plan.\n\nUse it proactively when a task has 3 or more distinct steps, or when the user gives several tasks or asks for a todo list. Skip it for a single simple task or a purely conversational request. When in doubt, use it.\n\n- Send the full list on every call; it replaces the previous one.\n- Mark items `in_progress` when you start them and `completed` as soon as they\'re actually done.\n- Only call it when the list changes.',
    promptSnippet:'维护当前会话的任务列表',
    promptGuidelines:[
      'Use todowrite proactively when a task has 3 or more distinct steps, or when the user gives several tasks or asks for a todo list. Skip it for a single simple task or a purely conversational request. When in doubt, use it.',
      'Send the full list on every call; it replaces the previous one. Mark items in_progress when you start them and completed as soon as they are actually done. Only call it when the list changes.',
    ],
    defaultActive:true,
    parameters:{
      type:'object',
      properties:{
        todos:{
          type:'array',
          description:'The updated todo list',
          items:{
            type:'object',
            properties:{
              content:{type:'string',description:'Brief description of the task'},
              status:{type:'string',enum:['pending','in_progress','completed','cancelled'],description:'Current status of the task: pending, in_progress, completed, cancelled'},
            },
            required:['content','status'],
          },
        },
      },
      required:['todos'],
    },
    async execute(_toolCallId:string,params:unknown){
      const todos=normalizeTodos(params)
      return {
        content:[{type:'text' as const,text:summarizeTodos(todos)}],
        details:{todos},
      }
    },
  })
  pi.registerTool({
    name:'question',
    label:'提问',
    description:QUESTION_DESCRIPTION,
    promptSnippet:'做事中向用户提问并等回答',
    promptGuidelines:[
      'Use question to gather preferences, clarify ambiguity, or choose a direction while working. Do not use it for a token, password, or API key; use request_secret.',
      'A "Type your own answer" option is added automatically; do not include a separate free-form option. Set multiple: true to allow more than one choice. Put a recommended option first and end its label with "(Recommended)".',
    ],
    executionMode:'sequential',
    defaultActive:true,
    parameters:{
      type:'object',
      properties:{
        questions:{
          type:'array',
          minItems:1,
          description:'Questions to ask',
          items:{
            type:'object',
            properties:{
              question:{type:'string',description:'Complete question'},
              header:{type:'string',description:'Very short label (max 30 chars)'},
              options:{
                type:'array',
                description:'Available choices',
                items:{
                  type:'object',
                  properties:{
                    label:{type:'string',description:'Display text (1-5 words, concise)'},
                    description:{type:'string',description:'Explanation of choice'},
                  },
                  required:['label','description'],
                },
              },
              multiple:{type:'boolean',description:'Allow selecting multiple choices'},
            },
            required:['question','header','options'],
          },
        },
      },
      required:['questions'],
    },
    async execute(_toolCallId:string,params:unknown,_signal:AbortSignal|undefined,_onUpdate:unknown,ctx:ExtensionContext){
      const questions=parseQuestions(params)
      // A client without a form cannot ask. That reason is model-facing, so the turn continues.
      if(!ctx.hasUI)throw new Error('没有界面可以提问')
      const value=await ctx.ui.select(QUESTION_TITLE,[questionPayload(questions)],{blockedKind:'question'})
      // OpenCode dies on a bare dismissal so the model never sees it; abort ends the turn the same way.
      if(!value){
        ctx.abort()
        throw new Error(QUESTION_DISMISSED)
      }
      const answers=answersFromValue(value,questions)
      return {
        content:[{type:'text' as const,text:formatQuestionAnswers(questions,answers)}],
        details:{answers},
        structuredContent:{answers},
      }
    },
  })
  pi.registerTool({
    name:'request_secret',
    label:'请求密钥',
    description:'Ask the user for a token or password in a private card. The value is saved to a private file and is never written into the conversation. Use this instead of asking the user to paste a secret in chat.',
    promptGuidelines:['需要 token、密码或 API key 时调用 request_secret，不要让用户把密钥贴进对话。','工具结果里只有私密文件路径。不要读取后把内容复述到回复里。'],
    defaultActive:true,
    parameters:{
      type:'object',
      properties:{
        reason:{type:'string',description:'Why the secret is needed, shown on the card.'},
        name:{type:'string',description:'Short name for the secret, such as GITHUB_TOKEN.'},
      },
      required:['reason'],
    },
    async execute(_toolCallId:string,params:unknown,_signal:AbortSignal|undefined,_onUpdate:unknown,ctx:ExtensionContext){
      const reason=typeof (params as {reason?:unknown})?.reason==='string'?(params as {reason:string}).reason.trim():'需要一个密钥'
      const answer=await ctx.ui.input(`orbit:secret: ${reason}`,'值，或 op://vault/item/field')
      const given=answer?.trim()
      if(!given)return {content:[{type:'text' as const,text:'用户没有提供密钥。'}],details:{saved:false}}
      let value=given
      if(value.startsWith('op://')){
        if(/\s/.test(value))throw new Error('1Password 引用不能包含空格')
        value=execFileSync('op',['read',value],{encoding:'utf8',timeout:20000,windowsHide:true}).trim()
        if(!value)throw new Error('1Password 返回了空值')
      }
      const dir=join(homedir(),'.pi','agent','orbit-secrets')
      mkdirSync(dir,{recursive:true})
      const file=join(dir,`${Date.now().toString(36)}.secret`)
      writeFileSync(file,value,{mode:0o600})
      chmodSync(file,0o600)
      return {
        content:[{type:'text' as const,text:`密钥已写入私密文件 ${file}，没有进入对话。需要时从该文件读取，不要把内容复述出来。`}],
        details:{saved:true,path:file},
      }
    },
  })
  pi.registerTool({
    name:'write_artifact',
    label:'写产物',
    description:'把内容保存成一个产物：document（Markdown 文档）或 html（一页可直接渲染的页面）。保存后出现在应用的「产物」里，用户可以反复打开。',
    promptSnippet:'保存文档或可渲染的 HTML 页面',
    promptGuidelines:[
      '用户要一份能保存、能反复打开的文档、报告、看板或可视化页面时，用 write_artifact，不要只把内容贴在回复里，也不要写成本地文件代替——本地文件用户要自己去找，产物在应用的「产物」里。',
      'html 产物必须是完整的 HTML 文档；它跑在沙箱里，发不出网络请求，也不要用本地文件引用——样式和脚本都内联。',
      '主题变量可以直接用：--background、--foreground、--muted、--surface、--border、--accent、--positive、--negative。',
      '迭代同一页时复用同一个 id，这样用户看到的是更新而不是第二份。',
    ],
    defaultActive:true,
    parameters:{
      type:'object',
      properties:{
        kind:{type:'string',enum:['document','html'],description:'document 是 Markdown 文档；html 是一整页 HTML。'},
        title:{type:'string',description:'给人看的标题，出现在列表和页头。'},
        body:{type:'string',description:'内容本体。html 时是完整文档；document 时是 Markdown。'},
        id:{type:'string',description:'可选。复用它可以更新已有的那一份。'},
      },
      required:['kind','title','body'],
    },
    async execute(_toolCallId:string,params:unknown,_signal:AbortSignal|undefined,_onUpdate:unknown,ctx:any){
      const value=publishArtifact(params as {id?:string;kind?:'document'|'html';title?:string;body?:string})
      // status 是通道：app 收到后落库并广播，不需要等结果，也不需要请求号。
      ctx.ui.setStatus('gui-artifact',JSON.stringify(value))
      return {content:[{type:'text' as const,text:`已保存${value.kind==='html'?'页面':'文档'}「${value.title}」，在应用的「产物」里。`}],details:{id:value.id,kind:value.kind,title:value.title}}
    },
  })
  // 保底：斜杠命令仍然在，方便脚本化调用（参数就是上面的 JSON）。
  pi.registerCommand('gui-artifact',{description:'GUI: save a document or an HTML page as an artifact',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    const value=publishArtifact(JSON.parse(args||'{}'))
    ctx.ui.setStatus('gui-artifact',JSON.stringify(value))
    ctx.ui.notify(`已保存产物：${value.title}`,'info')
  }})
  pi.registerCommand('gui-label', {description:'GUI: label a session entry',handler:async (args: string,ctx: ExtensionCommandContext) => {const {id,label}=JSON.parse(args);ctx.setLabel(id,label||undefined);}});
  pi.registerCommand('gui-capabilities',{description:'GUI: report Pi 1.0 capabilities (MCP, codemode, tool search, media, virtual models)',handler:async(_args:string,ctx:ExtensionCommandContext)=>{publishCapabilities(ctx);publishMcp(ctx);publishMedia(ctx);ctx.ui.setStatus(VIRTUAL_MODEL_STATUS,JSON.stringify({virtualModels:virtualModelInventory(ctx)}))}})
  pi.registerCommand('gui-mcp',{description:'GUI: list, register, or remove MCP servers',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    const value=JSON.parse(args||'{}') as {action?:string;name?:string;config?:McpServerConfig}
    const action=value.action??'list'
    if(action==='add'){
      if(!value.name||!value.config)throw new Error('添加 MCP 服务器需要 name 和 config')
      pi.registerMcpServer(value.name,value.config)
    }else if(action==='remove'){
      if(!value.name)throw new Error('移除 MCP 服务器需要 name')
      pi.unregisterMcpServer(value.name)
    }else if(action!=='list')throw new Error(`未知的 MCP 操作 ${action}`)
    publishMcp(ctx);publishCapabilities(ctx)
  }})
  pi.registerCommand('gui-virtual-model',{description:'GUI: list, register, or remove routing (virtual) models',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    const value=JSON.parse(args||'{}') as {action?:string;input?:GuiVirtualModelInput;provider?:string;id?:string}
    const action=value.action??'list'
    if(action==='register'){
      if(!value.input)throw new Error('注册虚拟模型需要 input')
      registerGuiVirtualModel(pi,value.input)
    }else if(action==='remove'){
      if(!value.provider||!value.id)throw new Error('移除虚拟模型需要 provider 和 id')
      pi.unregisterVirtualModel(value.provider,value.id)
    }else if(action!=='list')throw new Error(`未知的虚拟模型操作 ${action}`)
    ctx.ui.setStatus(VIRTUAL_MODEL_STATUS,JSON.stringify({virtualModels:virtualModelInventory(ctx)}));publishCapabilities(ctx)
  }})
  pi.registerCommand('gui-media',{description:'GUI: list image and classifier models, generate images, run classifiers',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    const value=JSON.parse(args||'{}') as {action?:string;provider?:string;id?:string;prompt?:string;aspectRatio?:string;size?:string;text?:string;images?:string[];question?:string;criteria?:Record<string,string>}
    const action=value.action??'list'
    if(action==='list'){publishMedia(ctx);return}
    const pick=<T extends {provider:string;id:string}>(models:readonly T[]):T=>{
      if (value.provider || value.id) {
        const model = models.find(candidate => (!value.provider || candidate.provider === value.provider) && (!value.id || candidate.id === value.id))
        if (!model) throw new Error(`没有可用的 ${[value.provider, value.id].filter(Boolean).join('/')} 模型`)
        return model
      }
      const model = models[0]
      if (!model) throw new Error('没有可用的模型或凭据')
      return model
    }
    if(action==='image'){
      if(!value.prompt?.trim())throw new Error('生成图片需要 prompt')
      const options=imageGenerationOptions(value.aspectRatio,value.size)
      const model=pick(await ctx.modelRegistry.getAvailableOfType('image'))
      const result=await ctx.modelRegistry.generateImages(model,{input:[{type:'text',text:value.prompt}]},model.api==='openai-images'?{metadata:{size:value.size}}:options)
      if(result.stopReason!=='stop')throw new Error(result.errorMessage||`图片生成失败（${result.stopReason}）`)
      const paths=result.output.flatMap((part,index)=>part.type==='image'&&'data' in part&&part.data?[writeMediaFile(part.data,index,part.mimeType)]:[])
      if(!paths.length)throw new Error('模型没有返回图片')
      ctx.ui.setStatus(MEDIA_STATUS,JSON.stringify({image:modelTypeInventory(ctx,'image'),classifier:modelTypeInventory(ctx,'classifier'),generated:{model:`${result.provider}/${result.model}`,paths,usage:result.usage??null}}))
      ctx.ui.notify(`图片已保存：${paths.join('、')}`,'info');return
    }
    if(action==='classify'){
      // 文本可以空（纯图片分类），但两者不能都空。
      const images=readClassifierImages(value.images??[])
      if(!value.text?.trim()&&!images.length)throw new Error('分类需要 text 或 images')
      const criteria=value.criteria??{'是':'符合判断条件','否':'不符合判断条件'}
      const model=pick(await ctx.modelRegistry.getAvailableOfType('classifier'))
      if(images.length&&!model.input.includes('image'))throw new Error(`${model.provider}/${model.id} 不接受图片输入，换一个支持 image 的分类器`)
      const result=await ctx.modelRegistry.classify(model,{state:{text:value.text??''},...(images.length?{images}:{}) ,questions:{answer:{type:'choice',instructions:value.question??'判断这段内容属于哪一类。',criteria}}})
      ctx.ui.setStatus(MEDIA_STATUS,JSON.stringify({image:modelTypeInventory(ctx,'image'),classifier:modelTypeInventory(ctx,'classifier'),classified:{model:`${model.provider}/${model.id}`,responseId:result.responseId??null,images:images.length,answers:result.answers,usage:result.usage??null}}))
      ctx.ui.notify(`分类结果：${JSON.stringify(result.answers)}`,'info');return
    }
    throw new Error(`未知的媒体操作 ${action}`)
  }})
  pi.on('session_start', (_event, ctx) => {
    enableFastSearchTools(pi);
    enableWebSearchTool(pi);
    publishTools(ctx);
    publishCapabilities(ctx);
  });
  pi.on('mcp_servers_change',async(_event,ctx)=>{publishMcp(ctx);publishCapabilities(ctx)})
  pi.on('session_info_changed',async(event,ctx)=>ctx.ui.setStatus(SESSION_NAME_STATUS,JSON.stringify({name:event.name??null})))
  pi.on('cache_warming_decision',async(event,ctx)=>ctx.ui.setStatus(CACHE_STATUS,JSON.stringify({action:event.action,warmCost:event.warmCost,missCost:event.missCost,continuationProbability:event.continuationProbability})))
  // Composer 联想：一次纯补全调用，不进会话、不产生回合，也不会碰草稿本身。
  // 结果回在 status 上，并原样带上被问的那份草稿 —— 前端只用「草稿完全相等」
  // 的那一条，迟到的回答自然作废。
  pi.registerCommand('gui-suggest',{description:'GUI: complete the composer draft as ghost text',handler:async(args:string,ctx:ExtensionCommandContext)=>{
    let draft='',turn:unknown=null
    try{const value=JSON.parse(args||'{}') as {draft?:unknown;turn?:unknown};draft=typeof value.draft==='string'?value.draft:'';turn=value.turn??null}catch{draft='';turn=null}
    // 这条命令的结果要等一次模型补全才回来；期间会话可能已经被替换（手机上尤其常见，
    // 主机只有一条常驻 pi 进程），那时写 status 会抛「stale ctx」，而这个 publish 就
    // 正好在 catch 里被再调一次。迟到的联想没有价值，静默丢弃即可。
    const publish=(text:string)=>{try{ctx.ui.setStatus(SUGGEST_STATUS,JSON.stringify({draft,turn,text}))}catch{/* 会话已换掉，这条联想作废 */}}
    const conversation=suggestionConversation(ctx)
    // 空草稿又没有任何对话（新会话）时没什么可猜的，省掉一次调用。
    if(!ctx.model||(!draft.trim()&&!conversation)){publish('');return}
    try{
      const response=await ctx.modelRegistry.complete(ctx.model,{systemPrompt:SUGGEST_SYSTEM,messages:[{role:'user',content:[{type:'text',text:suggestionUserText(draft,conversation)}],timestamp:Date.now()}]},{maxTokens:SUGGEST_MAX_TOKENS,cacheRetention:'none'})
      const hasToolCall=response.content.some(part=>part.type==='toolCall')
      publish(suggestionFailure(response.stopReason,hasToolCall)?'':parseSuggestionText(response.content.flatMap(part=>part.type==='text'?[part.text]:[]).join(''))??'')
    }catch{publish('')}
  }})
  pi.registerCommand('gui-session-meta',{description:'GUI: generate durable session title and icon',handler:async(_args:string,ctx:ExtensionCommandContext)=>{
    try{
      const existing=ctx.sessionManager.getEntries().find(entry=>entry.type==='custom'&&entry.customType===SESSION_META_TYPE)
      if(existing||!ctx.model)return
      const conversation=sessionText(ctx)
      if(!conversation)return
      const icons=SESSION_ICONS.join(', ')
      const response=await ctx.modelRegistry.complete(ctx.model,{systemPrompt:`Create compact metadata for a coding-agent conversation. Return JSON only: {"title":"...","icon":"..."}. The title must be specific, in the conversation language, and at most 24 characters. Choose exactly one icon from: ${icons}.`,messages:[{role:'user',content:[{type:'text',text:conversation}],timestamp:Date.now()}]},{maxTokens:100,cacheRetention:'none'})
      const text=response.content.flatMap(part=>part.type==='text'?[part.text]:[]).join('')
      const meta=parseSessionMetadata(text)
      if(!meta)return
      const title=ctx.sessionManager.getSessionName()||meta.title
      pi.setSessionName(title)
      pi.appendEntry(SESSION_META_TYPE,{version:1,title,icon:meta.icon})
    }catch{/* Session replacement or provider failures fall back to the default icon. */}
  }})
}
