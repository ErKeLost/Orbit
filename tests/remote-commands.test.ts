/**
 * The phone can run the desktop's own commands (`host.invoke`), so the set of
 * reachable commands is a security boundary and the *only* place where "the
 * phone may do X" is decided.
 *
 * Two ways it can go wrong, both invisible at runtime:
 *
 * * an allowlisted name that no longer exists — the phone asks for a command
 *   that was renamed and gets "命令没有远端实现" only when a user tries it;
 * * a new command that nobody decided about — it silently stays desktop-only,
 *   which is how "my phone cannot open files" happens in the first place.
 *
 * So every registered command must be either mirrored or explicitly excluded
 * with a reason, and the exclusion list may not rot.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const REMOTE_OPS = readFileSync("src-tauri/src/remote_ops.rs", "utf8")
const LIB = readFileSync("src-tauri/src/lib.rs", "utf8")

function filesUnder(root: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(root)) {
    const path = join(root, entry)
    if (statSync(path).isDirectory()) found.push(...filesUnder(path))
    else if (path.endsWith(".ts") || path.endsWith(".tsx")) found.push(path)
  }
  return found
}

/** Names passed to `tauri::generate_handler!`. */
function registeredCommands(): string[] {
  const block = LIB.slice(LIB.indexOf("generate_handler!["))
  const body = block.slice(0, block.indexOf("])"))
  return [...body.matchAll(/^\s*(?:#\[[^\]]+\]\s*)?[a-z0-9_]+::([a-z0-9_]+),?/gm)]
    .map((match) => match[1]!)
    .sort()
}

/** Names in the `REMOTE_COMMANDS` table. */
function allowedCommands(): string[] {
  const start = REMOTE_OPS.indexOf("pub const REMOTE_COMMANDS")
  const body = REMOTE_OPS.slice(start, REMOTE_OPS.indexOf("];", start))
  return [...body.matchAll(/^\s*"([a-z0-9_]+)",/gm)].map((match) => match[1]!).sort()
}

/** Names the `dispatch` match answers, read from its arms. */
function dispatchedCommands(): string[] {
  const start = REMOTE_OPS.indexOf("pub async fn dispatch")
  const end = REMOTE_OPS.indexOf("/// Look a payload key up", start)
  const body = REMOTE_OPS.slice(start, end)
  // An arm may carry a `#[cfg(...)]` attribute on the line above it.
  return [...body.matchAll(/^\s*(?:#\[[^\]]+\]\s*)?"([a-z0-9_]+)" =>/gm)].map((match) => match[1]!).sort()
}

/**
 * Commands that are deliberately desktop-only, with the reason. Each one is
 * about *the device the phone is holding*, or about the pairing host itself.
 */
const EXCLUDED: Record<string, string> = {
  create_session_worktree: "session checkout management is available in the desktop branch picker",
  fork_session: "forks local desktop session JSONL files and optional Git worktrees",
  session_fork_lineage: "reads local desktop session JSONL parent lineage metadata",
  promote_btw_session: "promotes a desktop /btw side-question JSONL into a workspace session or worktree",
  list_session_worktree_refs: "offers baseline revisions in the desktop-only independent session dialog",
  list_session_worktrees: "session checkout management is available in the desktop branch picker",
  merge_session_worktree: "merging or applying a session worktree back to the main repo is desktop-only",
  purge_session_worktree: "permanently deleting a session worktree and branch is desktop-only",
  remove_session_worktree: "session checkout management is available in the desktop branch picker",
  restore_session_worktree: "session checkout management is available in the desktop branch picker",
  pi_process_stats: "perf HUD instrument: pids and resident memory of this desktop's own Pi processes; the phone has none of them",
  list_provider_auth: "local Provider settings and account management; remote setup is not exposed",
  desktop_agent_capabilities: "standalone macOS desktop companion model and STT discovery",
  desktop_agent_start: "starts standalone macOS native transparent NSPanel desktop companion",
  desktop_agent_exit: "exits standalone macOS desktop companion and restores main window",
  desktop_agent_demo: "runs zero-click 7-state Orbit Logo showcase on local desktop overlay",
  desktop_agent_run: "executes standalone Freefall-style vision-action loop on this desktop",
  desktop_agent_stop: "stops the active standalone desktop companion run",
  desktop_agent_confirm: "answers the native desktop companion confirmation pill",
  desktop_agent_overlay_update: "updates live mic level, transcript, and state on local desktop overlay",
  desktop_agent_apply_prefs: "updates local native overlay visual, privacy, and takeover preferences",
  desktop_live_start: "starts a native multimodal Live WebSocket session with CoreAudio and ScreenCaptureKit on this desktop",
  desktop_live_stop: "stops the active native multimodal Live session on this desktop",
  desktop_native_voice_start: "starts native CoreAudio hands-free VAD or push-to-talk capture on this desktop",
  desktop_native_ptt_finish: "finishes native CoreAudio push-to-talk capture and transcribes on this desktop",
  desktop_native_voice_stop: "stops native CoreAudio voice capture on this desktop",
  desktop_list_running_apps: "lists running GUI applications on this desktop for private single-app and background mode",
  desktop_app_notes_list: "reads per-app desktop companion notes stored on this machine",
  desktop_app_notes_add: "writes per-app desktop companion notes stored on this machine",
  desktop_app_notes_remove: "deletes per-app desktop companion notes stored on this machine",
  desktop_routines_list: "lists recorded safe desktop routines stored on this machine",
  desktop_routines_delete: "deletes a recorded safe desktop routine stored on this machine",
  desktop_routines_replay: "replays a recorded desktop routine directly on this desktop",
  desktop_insert_answer: "types the latest desktop AnswerCard text into the active desktop window",
  desktop_agent_set_exclude_apps: "configures bundle IDs excluded from this desktop's screen capture",
  desktop_tasks_list: "lists persistent tracked desktop tasks stored on this machine",
  desktop_task_status: "reads status of a tracked desktop task stored on this machine",
  desktop_agent_point: "points the native desktop overlay cursor/highlight on this screen",
  desktop_audio_list_input_devices: "lists local microphone input devices on this desktop",
  desktop_audio_set_input_device: "selects the local microphone input device on this desktop",
  desktop_memory_get: "reads persistent desktop companion user memory stored on this machine",
  desktop_memory_set_enabled: "toggles persistent desktop companion user memory on this machine",
  desktop_memory_clear: "clears persistent desktop companion user memory stored on this machine",
  desktop_history_list: "lists up to 200 persisted desktop companion task runs and timing waterfalls on this machine",
  desktop_history_clear: "clears persisted desktop companion task history on this machine",
  desktop_history_export_tsv: "exports timing waterfall TSV for a local desktop companion task run",
  desktop_consent_status: "checks local first-frame screen/audio disclosure consent state on this machine",
  desktop_consent_accept: "records first-frame disclosure consent for external recipients on this machine",
  desktop_consent_reset: "resets first-frame disclosure consent state on this machine",
  desktop_diagnostic_report: "builds a redacted desktop companion diagnostic report for this machine",
  desktop_speech_models_list: "lists local offline speech models stored on this desktop",
  desktop_speech_model_install: "downloads a local offline speech model onto this desktop",
  desktop_speech_model_remove: "deletes a local offline speech model from this desktop",
  desktop_overlay_set_disclosure: "updates the live screen-sharing disclosure badge in this desktop's menu bar",
  desktop_command_box_toggle: "toggles the floating desktop companion command box on this desktop",
  desktop_mcp_start: "starts the loopback-only desktop control MCP HTTP server on this machine",
  desktop_mcp_stop: "stops the loopback-only desktop control MCP HTTP server on this machine",
  desktop_mcp_status: "reads status and client config snippet of the local desktop control MCP server",
  // 冬日雪景是这台 Mac 桌面上的原生动效：面板、Metal 图层和窗口跟踪都只存在于桌面进程。
  snow_scene_status: "reads the local macOS snow-scene host on this desktop",
  snow_scene_set_enabled: "starts or stops the local macOS snow-scene panels on this desktop",
  snow_scene_set_intensity: "changes this desktop's snow-scene density",
  snow_scene_set_capture_visible: "toggles whether this desktop's snow panels show up in screen capture",
  snow_scene_summon_plow: "summons the snow plow on this desktop's screens",
  snow_scene_summon_santa: "summons Santa on this desktop's windows",
  logout_provider: "local Provider settings and account management; remote setup is not exposed",
  start_provider_login: "local Provider settings and account management; remote setup is not exposed",
  provider_login_status: "local Provider settings and account management; remote setup is not exposed",
  answer_provider_login: "local Provider settings and account management; remote setup is not exposed",
  cancel_provider_login: "local Provider settings and account management; remote setup is not exposed",
  magpie_status: "local Provider settings and account management; remote setup is not exposed",
  connect_magpie: "local Provider settings and account management; remote setup is not exposed",
  get_pi_runtime_settings: "local Pi process configuration; remote environment management is not exposed",
  save_pi_runtime_settings: "local executable, arguments and private process environment",
  probe_pi_runtime: "tests an executable on this desktop without creating a session",
  runtime_health: "reads this machine's runtime paths and probe output; a phone has no such runtime",
  usage_report: "aggregates this machine's session JSONL files",
  usage_sessions: "aggregates this machine's session JSONL files",
  list_pi_packages: "reads this machine's Pi settings.json and runs `pi list`",
  install_pi_package: "runs npm/git on this machine and writes its settings.json",
  remove_pi_package: "writes this machine's Pi settings.json",
  update_pi_packages: "runs npm/git on this machine",
  runtime_environment: "the phone's own runtime boundary; it decides the routing",
  mobile_update_probe: "checks this phone's APK",
  mobile_update_install: "installs on this phone",
  background_connection_status: "the phone's own service state",
  set_background_connection: "starts and stops a service on the phone",
  remote_host_start: "the Host's lifecycle; a phone that stopped it would cut itself off",
  remote_host_stop: "the Host's lifecycle",
  remote_host_status: "the Host's lifecycle",
  remote_host_set_theme: "the Host's own chrome",
  publish_projects: "the desktop window publishing its registry; not a phone question",
  relay_settings_status: "pairing transport configuration",
  save_relay_settings: "pairing transport configuration",
  // 切换会话的两条快路径都建立在「这台机器的磁盘」上：`session_stamp` 读文件戳，
  // `session_tail` 直接读会话 JSONL 的尾部。手机不跑这套缓存（它通过 remote host
  // 的 session.list/get_messages 拿历史），而且尾页里抽出来的图片路径是本机的。
  session_stamp: "checks this machine's session file for the desktop's transcript cache",
  session_project: "projects this machine's session JSONL; the phone uses the Host's session.list/get_messages",
  session_image: "reads one image out of this machine's session JSONL",
  set_keep_awake: "the wake assertion belongs to the machine it protects",
  automation_service_status: "reports this desktop's LaunchAgent state; the phone has no Orbit app to keep running",
  automation_service_set_enabled: "installs or removes a LaunchAgent on this desktop only",
  pi_connect: "hands out a webview-local event channel; phones attach instead",
  clipboard_file_paths: "reads the clipboard of the device in front of the user",
  read_file_attachment: "takes a path from a picker on this device",
  save_media_file: "writes to a path chosen on this device",
  copy_media_file: "copies to a path chosen on this device",
  screen_status: "the screen channel is captured and subscribed, not called",
  screen_displays: "the screen channel is captured and subscribed, not called",
  screen_request_permission: "screen-recording consent is given at the desktop",
  screen_stop: "the screen channel is captured and subscribed, not called",
  // 语音转写在桌面今天就是仅本机的：读写这台机器的 speech.json / auth.json，
  // 转写请求也从桌面的网络发出。镜像到手机等手机端麦克风权限打通后再说。
  // 浏览器栏在桌面上（screencast 帧 + 真实 Chrome 进程），手机端没有这一栏：
  // 它的「屏幕」通道给的是桌面像素，不是浏览器的 DOM，因此这三个命令先只在桌面。
  // 第三栏的引擎视图是窗口里的一个子视图，不是可以远端调用的东西：它没有
  // 客户端连接的概念，而且 `browser_view_eval` 能在这个页面上执行任意脚本。
  browser_view_sync: "places the desktop window's own child web view",
  browser_view_navigate: "drives the desktop window's own child web view",
  browser_view_go: "drives the desktop window's own child web view",
  browser_view_reload: "drives the desktop window's own child web view",
  browser_view_stop: "drives the desktop window's own child web view",
  browser_view_set_audio_muted: "mutes audio from the desktop window's own native browser tab",
  browser_view_eval: "runs a script inside the desktop window's child web view",
  browser_view_status: "reports the desktop window's own child web view",
  browser_view_activate: "says which desktop browser tab is in front",
  browser_view_page: "reads the title, address and load flag of the desktop's browser tab",
  browser_view_close: "closes the desktop window's own child web view",
  browser_view_restore: "restores this desktop window's live native browser pages",
  browser_view_reconcile: "closes this window's child web views whose tab is gone",
  // The import is about *this* machine's profiles: it reads another browser's
  // cookie database and writes the desktop's own browser profile. A phone has
  // neither side of that, and nothing about it is a phone question.
  browser_import_sources: "lists this machine's browser profiles",
  browser_import_state: "reports this machine's last browser-login import",
  browser_import_session: "copies a session between this machine's browser profiles",
  browser_client_report: "writes the desktop's own log; there is no browser column on the phone",
  // Pre-existing gap, recorded here rather than left undecided: this writes the
  // desktop's mcp.json, which the phone cannot read back or act on.
  set_mcp_auto_codemode: "writes the desktop's mcp.json configuration",
  speech_config: "reads the desktop's speech.json; the phone has no agent dir",
  save_speech_config: "writes the desktop's speech.json",
  save_speech_api_key: "writes the desktop's auth.json",
  transcribe_audio: "desktop voice input; the phone has no mic permission plumbing yet",
  rime_speak: "one-shot Coda speech on the desktop; a phone call uses Prism instead",
  save_rime_api_key: "writes the desktop's auth.json; the key never reaches the phone",
  // 产物存在桌面端的 app_data 目录里，手机既没有那块盘也没有它的一份副本。
  // 手机要读产物是**应该做**的事，但那要在 Host 上开一条读通道，是另一件事。
  artifacts_list: "reads the desktop's app_data; the phone has no copy of that store",
  artifacts_get: "reads the desktop's app_data; the phone has no copy of that store",
  artifacts_upsert: "writes the desktop's app_data; the phone has no copy of that store",
  artifacts_delete: "writes the desktop's app_data; the phone has no copy of that store",
  // 历史图片落盘后返回本机路径：手机的相册不在这个文件系统里，它仍然走
  // `session_image`（base64），所以这条命令不需要镜像。
  session_image_file: "returns a path on this machine's disk; the phone reads session_image instead",
  // 拖拽是桌面 Finder 里的手势，拖的是这台机器的文件系统；手机没有拖拽来源。
  // （这条本来就漏了，测试一直是红的：补上理由，而不是让它继续挂着。）
  stage_drag_file: "stages a file dragged from this desktop's file system",
  // quick composer 是一个桌面窗口（全局快捷键 + 无边框小窗），手机上不存在这个形状。
  quick_toggle: "shows a desktop-only window; the phone has no global shortcut",
  quick_hide: "hides a desktop-only window",
  quick_send: "delivers into the desktop's main window",
  quick_scope: "tells the desktop-only window where the main window is",
  // 启动画面是桌面窗口的事：手机没有 splash，主窗口由 setup 直接显示。
  splash_painted: "the desktop's own splash window reports its first frame",
  reveal_main_window: "swaps the desktop's splash for the main window; the phone has neither",
  companion_escape_watch: "starts the desktop-only Esc×2 and user-takeover event tap",
  companion_escape_status: "asks whether the desktop-only Esc×2 tap is live and permitted",
  companion_permissions_status: "probes this desktop's macOS TCC permissions for Desktop Companion",
  companion_open_permission_settings: "opens this desktop's System Settings privacy pane",
  speech_test: "runs a local STT connectivity test from desktop Voice Settings",
  speech_speak: "synthesizes or plays optional Companion TTS replies on this desktop",
  speech_list_voices: "lists desktop Live/TTS speaker roles from local config and provider catalogs",
  speech_stop_speak: "stops active Companion TTS playback on this desktop",
  speech_stream_start: "opens a desktop-only Volcengine V3 streaming ASR WebSocket for push-to-talk",
  speech_stream_audio: "streams desktop microphone PCM chunks into the active V3 ASR WebSocket",
  speech_stream_finish: "closes the desktop streaming ASR turn and collects the final transcript",
  speech_stream_cancel: "aborts the active desktop streaming ASR WebSocket immediately",
  // 钉钉桥接的「这台机器的账号与环境」那一半。收件箱、发送和状态是镜像的：在手机上
  // 确认一条草稿和在桌面上点确认是同一个手势。登录要在桌面上弹浏览器授权，安装会在
  // 这台机器上跑 npm，设置里的 dws 路径是这台机器上要被当子进程启动的可执行文件。
  dingtalk_login: "opens a browser on this desktop to authorise dws; local account management",
  dingtalk_logout: "signs this desktop's dws out; local account management",
  dingtalk_install: "runs npm on this machine and writes its app_data",
  dingtalk_employee: "manages the desktop account's group employee definitions and advances its workflow tasks; local files and sessions",
  dingtalk_employee_tick: "launches due employee schedules on the desktop that owns the project",
  dingtalk_inbox_claim: "claims queued turns for the local desktop Pi session worker",
  dingtalk_skill_evolution: "reviews evidence and applies local DingTalk skill revisions under the desktop account",
  dingtalk_skill_review: "runs the local Pi review of completed DingTalk tasks in the bound project",
  dingtalk_skill_eval: "runs local desktop A/B regression evaluation for a pending DingTalk skill proposal",
  dingtalk_config_save: "names the executable this desktop spawns as its dws; local settings",
  dingtalk_persona: "reads and edits the verified DingTalk account's reply preferences on this desktop",
  // 项目记忆是这台电脑上的一个本地文件，起草只在这台机器上跑；手机既不需要也不该改它。
  dingtalk_memory_recall: "selects scoped context and recall for a draft that runs on the desktop",
  dingtalk_finish_draft: "attests read results observed in a DingTalk turn on this desktop",
  dingtalk_learned_method: "inspects or withdraws the current desktop account's source-backed method",
  dingtalk_personal_memory: "edits reusable knowledge for the desktop's currently authenticated DingTalk account",
  dingtalk_group_correction: "edits a reply memory scoped to the desktop's current account and bound project and group",
  dingtalk_memory_entries: "lists the desktop's local reply ledger for one bound group so a desktop session can judge what to keep",
  dingtalk_memory_forget: "removes ledger entries the desktop's curation session judged worthless; local file on this machine",
  dingtalk_route_incoming: "runs a lightweight desktop LLM turn to route an incoming DingTalk message across live desktop sessions",
  dingtalk_mark_steered: "links a claimed desktop message to a live desktop session for authorized mid-turn steer replies",
  dingtalk_mid_turn_reply: "delivers a mid-turn reply from a running desktop Pi session through the bound desktop account's safety gates",
  dingtalk_release_steered: "returns an unreplied steered message to the desktop queue if its target session settled early",
  dingtalk_send_ack: "sends a one-time non-terminal progress ack through the bound desktop account's safety gates while a task runs",
  dingtalk_send_agent_files: "sends validated workspace/temp images, videos, audio, or files attached by an automated desktop agent reply",
  dingtalk_task_route: "classifies a claimed desktop message and links it to its verified original task",
  dingtalk_task_continue: "links an unquoted follow-up drafted on the desktop to its verified local task worktree",
  dingtalk_task_relabel_branch: "renames a desktop task worktree branch to match local repository conventions",
  dingtalk_dispatch_tasks: "splits a multi-task message into parallel/stacked desktop task worktrees",
  dingtalk_team_facts: "reads and writes scoped L2 team facts and slang glossary in desktop app_data",
  dingtalk_task_prepare: "reserves a project session for the desktop's authenticated group binding",
  dingtalk_task_context: "selects the prior task's context for an authenticated desktop session",
  dingtalk_images: "loads pictures from the original DingTalk message using the bound desktop account",
  dingtalk_files: "downloads the message's own attachments into this desktop's data directory; the drafting session runs here and reads them by absolute path",
  dingtalk_send_files: "sends local files through the bound desktop account and its dweb working directory; a phone has neither the files nor dws",
  dingtalk_task_retry_mr: "reconciles a publication through the bound desktop's GitLab account",
  dingtalk_task_finish: "accepts the result of the attributed development turn on the desktop",
  dingtalk_task_gitlab: "resolves the configured desktop project's fetch remote to an existing GitLab project",
  // 技能目录在这台电脑上（用户目录 + 群绑定项目的检出），起草和开发会话也都在这里跑；
  // 设置页只在桌面端打开，手机不需要这份清单。
  dingtalk_skills: "lists the Agent Skills installed on this desktop and in its project checkouts; the settings page and the sessions that load them are desktop-only",
  dingtalk_task_publish: "publishes the desktop task branch using its Git and GitLab credentials",
  dingtalk_memory_clear: "clears this desktop's DingTalk memory and local Hindsight index",
  // 抖音频道的同一半：扫码登录要在这台电脑上弹二维码，安装会下载官方发行包，设置里有
  // douyin-open-cli 的路径。
  douyin_login: "shows a QR code on this desktop and stores the ticket locally; local account management",
  douyin_logout: "signs this desktop's douyin-open-cli out; local account management",
  douyin_install: "downloads and unpacks the official CLI into this machine's app_data",
  douyin_config_save: "names the executable this desktop spawns as its CLI; local settings",
}

describe("remote command boundary", () => {
  test("every registered command is mirrored or explicitly excluded", () => {
    const allowed = new Set(allowedCommands())
    const undecided = registeredCommands().filter((name) => !allowed.has(name) && !(name in EXCLUDED))
    expect({ undecided }).toEqual({ undecided: [] })
  })

  test("the exclusion list does not outlive the commands it describes", () => {
    const registered = new Set(registeredCommands())
    const allowed = new Set(allowedCommands())
    const stale = Object.keys(EXCLUDED).filter((name) => !registered.has(name))
    const mirrored: string[] = []
    for (const name of Object.keys(EXCLUDED)) {
      // A name that is both excluded and allowed would be a contradiction: the
      // allowlist would win at runtime and the reason would be a lie.
      if (allowed.has(name)) mirrored.push(name)
    }
    expect({ stale, mirrored }).toEqual({ stale: [], mirrored: [] })
  })

  test("the allowlist and the dispatch table agree", () => {
    const allowed = new Set(allowedCommands())
    const dispatched = new Set(dispatchedCommands())
    const unhandled = [...allowed].filter((name) => !dispatched.has(name))
    const unreachable = [...dispatched].filter((name) => !allowed.has(name))
    // `ax_observe` is compiled only on macOS, so it is allowed but may be
    // missing from the arms elsewhere; everything else must line up.
    expect({ unhandled, unreachable }).toEqual({ unhandled: [], unreachable: [] })
  })

  test("every allowlisted name is a registered command", () => {
    const registered = new Set(registeredCommands())
    const unknown = allowedCommands().filter((name) => !registered.has(name))
    expect({ unknown }).toEqual({ unknown: [] })
  })

  test("every call goes through the router", () => {
    // The mirror only works while `invoke` is the app's own (`lib/native.ts`),
    // which decides between the local backend and the paired desktop. One direct
    // import of Tauri's `invoke` elsewhere is how a new feature quietly becomes
    // desktop-only — the exact defect this whole boundary exists to prevent.
    const direct: string[] = []
    for (const file of filesUnder("src")) {
      if (file.replace(/\\/g, "/").endsWith("lib/native.ts")) continue
      const source = readFileSync(file, "utf8")
      if (/import\s*\{[^}]*\binvoke\b[^}]*\}\s*from\s*"@tauri-apps\/api\/core"/.test(source)) direct.push(file)
    }
    expect({ direct }).toEqual({ direct: [] })
  })
})
