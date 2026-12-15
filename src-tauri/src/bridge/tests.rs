//! The bridge registry, Pi runtime resolution, and the streaming batch that
//! the session reader drives (which now lives in `pi_session`).
use super::*;
use crate::pi_session::{is_pi_burst_event, safe_pi_diagnostic, PiEventBatch};
use crate::sessions_cmd::remove_jsonl_files;
use std::time::Duration;

#[test]
fn pi_event_batch_holds_only_while_upstream_still_has_data() {
    let mut batch = PiEventBatch::new(8, Duration::from_secs(60));
    assert!(batch.push(json!({"type": "message_update"}), true).is_none());
    assert!(batch.push(json!({"type": "message_update"}), true).is_none());
    // 缓冲区排空 → 立刻冲刷，不把已到手的事件压着等下一行
    let flushed = batch.push(json!({"type": "message_update"}), false).unwrap();
    assert_eq!(flushed.len(), 3);
    assert!(batch.take().is_none(), "flush 之后批必须是空的");
}

#[test]
fn pi_event_batch_flushes_at_the_size_cap() {
    let mut batch = PiEventBatch::new(3, Duration::from_secs(60));
    assert!(batch.push(json!({"type": "message_update"}), true).is_none());
    assert!(batch.push(json!({"type": "message_update"}), true).is_none());
    let flushed = batch.push(json!({"type": "message_update"}), true).unwrap();
    assert_eq!(flushed.len(), 3);
}

#[test]
fn pi_event_batch_take_is_none_when_empty() {
    let mut batch = PiEventBatch::new(8, Duration::from_secs(60));
    assert!(batch.take().is_none());
}

#[test]
fn pi_event_batching_only_swallows_burst_events() {
    // 只有连发的流式事件允许进批；落定/响应/错误类必须逐条立即转发。
    for kind in ["message_update", "tool_execution_update"] {
        assert!(is_pi_burst_event(&json!({"type": kind, "payload": {}})));
    }
    for kind in [
        "message_start",
        "message_end",
        "agent_start",
        "agent_end",
        "agent_settled",
        "tool_execution_start",
        "tool_execution_end",
        "response",
        "queue_update",
    ] {
        assert!(!is_pi_burst_event(&json!({"type": kind})), "{kind} must not be batched");
    }
    assert!(!is_pi_burst_event(&json!({"type": 12})));
    assert!(!is_pi_burst_event(&json!({})));
}

fn temporary_root(label: &str) -> PathBuf {
    let suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("pi-gui-{label}-{}-{suffix}", std::process::id()))
}

#[test]
fn project_pi_resolution_prefers_the_bundled_cli_for_nested_workspaces() {
    let root = temporary_root("pi-resolution");
    let nested = root.join("packages/app/src");
    let bundle = root.join("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir_all(bundle.parent().unwrap()).unwrap();
    fs::write(&bundle, "#!/usr/bin/env node\n").unwrap();

    let (resolved, source) = pi_path_for_project(None, &nested).unwrap();
    assert_eq!(resolved, native_path(&bundle.canonicalize().unwrap()));
    assert_eq!(source, "project");

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn project_pi_resolution_uses_bundle_entrypoint_when_both_builds_exist() {
    let root = temporary_root("pi-resolution-order");
    let nested = root.join("workspace");
    let bundle = root.join("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    let legacy = root.join("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir_all(bundle.parent().unwrap()).unwrap();
    fs::write(&bundle, "bundle").unwrap();
    fs::write(&legacy, "legacy").unwrap();

    assert_eq!(
        bundled_pi_path(&nested).unwrap(),
        native_path(&bundle.canonicalize().unwrap())
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn configured_pi_executable_receives_the_environment_during_version_probe() {
    use std::os::unix::fs::PermissionsExt;
    let root = temporary_root("configured-pi");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("pi");
    fs::write(&path, "#!/bin/sh\n[ \"$PI_TEST_PROFILE\" = 'profile-a' ] || exit 1\nprintf '1.5.0\\n'\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    let settings = crate::pi_runtime_settings::PiRuntimeSettings { binary_path:path.to_string_lossy().into_owned(), environment:vec![crate::pi_runtime_settings::EnvironmentVariable{name:"PI_TEST_PROFILE".into(),value:"profile-a".into(),sensitive:false,value_redacted:false}],..Default::default() };
    assert!(pi_is_executable(&path));
    let outcome = pi_version(Path::new("unused-node"), &path, true, &settings);
    assert_eq!(outcome.version.as_deref(), Some("1.5.0"));
    assert!(outcome.ok);
    assert!(!outcome.invocation.is_empty());

    // A failing probe keeps the exit code and the captured stderr instead of
    // collapsing every reason into the same opaque sentence.
    let broken = root.join("pi-broken");
    fs::write(
        &broken,
        "#!/bin/sh\necho 'Error: Cannot find module quickjs' >&2\nexit 7\n",
    )
    .unwrap();
    fs::set_permissions(&broken, fs::Permissions::from_mode(0o700)).unwrap();
    let failure = pi_version(
        Path::new("unused-node"),
        &broken,
        true,
        &crate::pi_runtime_settings::PiRuntimeSettings::default(),
    );
    assert!(!failure.ok);
    assert_eq!(failure.exit_code, Some(7));
    assert!(failure.stderr_tail.contains("Cannot find module quickjs"));
    assert!(failure.message().contains("退出码 7"), "{}", failure.message());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn pi_diagnostics_are_bounded_redacted_and_ignore_secrets() {
    let home = PathBuf::from("/Users/example");
    let lines = vec![
        "Authorization: Bearer private-value".to_string(),
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/Users/example/runtime/helper.ts'"
            .to_string(),
    ];
    let message = safe_pi_diagnostic(&lines, &home).unwrap();
    assert!(message.contains("ERR_MODULE_NOT_FOUND"));
    assert!(message.contains("~/runtime/helper.ts"));
    assert!(!message.contains("private-value"));
    assert!(message.len() <= 500);
}

#[test]
fn pi_diagnostics_lead_with_the_error_header_not_the_entry_frame() {
    // Node's transcript for an uncaught throw inside the bundled runtime: the
    // frames at the bottom contain "module" and used to eat the whole budget.
    let home = PathBuf::from("/Users/example");
    let lines = vec![
        "file:///Applications/Orbit.app/Contents/Resources/resources/pi-runtime/cli-9mwg0kmq.js:62620".to_string(),
        "    throw new Error(`No bash shell found. Options:\\n` +".to_string(),
        "    ^".to_string(),
        String::new(),
        "Error: No bash shell found. Options:".to_string(),
        "  1. Install Git for Windows: https://git-scm.com/download/win".to_string(),
        "  2. Add your bash to PATH (Cygwin, MSYS2, etc.)".to_string(),
        "  3. Set shellPath in settings.json".to_string(),
        String::new(),
        "    at getShellConfig (file:///Applications/Orbit.app/Contents/Resources/resources/pi-runtime/cli-9mwg0kmq.js:62620:15)".to_string(),
        "    at async Module.executeUserEntryPoint [as node:internal/modules/run_main:101:5] {".to_string(),
        "  code: 'ERR_UNHANDLED_REJECTION'".to_string(),
        "Node.js v24.16.0".to_string(),
    ];
    let message = safe_pi_diagnostic(&lines, &home).unwrap();
    let parts: Vec<&str> = message.split(" · ").collect();
    assert_eq!(parts.len(), 4, "{message}");
    assert_eq!(parts[0], "Error: No bash shell found. Options:");
    assert_eq!(parts[1], "1. Install Git for Windows: https://git-scm.com/download/win");
    assert_eq!(parts[2], "2. Add your bash to PATH (Cygwin, MSYS2, etc.)");
    assert!(parts[3].starts_with("at getShellConfig ("), "{message}");
    assert!(!message.contains("executeUserEntryPoint"), "{message}");
    assert!(!message.contains("ERR_UNHANDLED_REJECTION"), "{message}");
}

#[test]
fn pi_diagnostics_skip_a_header_that_carries_a_credential() {
    let home = PathBuf::from("/Users/example");
    let lines = vec![
        "Error: token=abc123 is not a valid credential".to_string(),
        "    at load (/Users/example/orbit/resources/pi-runtime/cli.js:1:1)".to_string(),
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/Users/example/orbit/resources/helper.ts'"
            .to_string(),
    ];
    let message = safe_pi_diagnostic(&lines, &home).unwrap();
    assert!(message.starts_with("Error [ERR_MODULE_NOT_FOUND]"), "{message}");
    assert!(message.contains("~/orbit/resources/pi-runtime/cli.js"), "{message}");
    assert!(!message.contains("abc123"), "{message}");
}

#[test]
fn pi_diagnostics_fall_back_to_keywords_without_a_header() {
    let home = PathBuf::from("/Users/example");
    let warning = vec!["Warning: No models available. Use /login to log into a provider.".to_string()];
    assert!(safe_pi_diagnostic(&warning, &home).is_none());
    let lines = vec![
        "    at Module._load (node:internal/modules/cjs/loader:1:1)".to_string(),
        "Cannot find module '/Users/example/orbit/resources/helper.ts'".to_string(),
    ];
    let message = safe_pi_diagnostic(&lines, &home).unwrap();
    assert_eq!(message, "Cannot find module '~/orbit/resources/helper.ts'");
}

fn worker() -> Worker {
    #[cfg(unix)]
    let mut command = Command::new("/bin/cat");
    #[cfg(windows)]
    let mut command = {
        let mut cmd = Command::new("sort.exe");
        crate::hide_window_console(&mut cmd);
        cmd
    };
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let stdin = child.stdin.take().unwrap();
    Worker {
        child: Arc::new(Mutex::new(child)),
        stdin: Arc::new(Mutex::new(stdin)),
        cwd: std::env::temp_dir(),
        v3_session_id: None,
        shadow_connection_id: None,
    }
}
#[test]
fn resolve_answers_with_the_worker_that_owns_a_path_spelling() {
    let bridge = Bridge::default();
    let root = std::env::temp_dir().join(format!(
        "orbit-bridge-resolve-{}",
        std::process::id()
    ));
    let real = root.join("project");
    let alias = root.join("link");
    fs::create_dir_all(&real).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    #[cfg(not(unix))]
    let alias = real.clone();

    let canonical = native_path(&real.canonicalize().unwrap());
    let id = alias.to_string_lossy().into_owned();
    let mut owned = worker();
    owned.cwd = canonical.clone();
    bridge.0.lock().unwrap().insert(id.clone(), owned);

    // Sending resolves the alias so a phone's spelling reaches the worker…
    assert!(bridge
        .send(&id, json!({"type":"get_state"}))
        .is_ok());
    // …and `resolve` publishes which connection did, which is what lets the
    // phone attach to a project the desktop has open under another spelling.
    let (resolved_id, resolved_cwd) = bridge.resolve(&id).unwrap();
    assert_eq!(resolved_id, id);
    assert_eq!(resolved_cwd, canonical.to_string_lossy());
    // Trailing slashes and unknown paths are handled without panicking.
    assert!(bridge.resolve(&format!("{id}/")).is_some());
    assert!(bridge.resolve(&root.join("missing").to_string_lossy()).is_none());

    bridge.stop();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn disconnecting_one_project_keeps_the_other_process_alive() {
    let bridge = Bridge::default();
    let a = worker();
    let b = worker();
    let b_child = b.child.clone();
    bridge.0.lock().unwrap().insert("a".into(), a);
    bridge.0.lock().unwrap().insert("b".into(), b);
    bridge.stop_project("a");
    assert!(!bridge.0.lock().unwrap().contains_key("a"));
    assert!(bridge.0.lock().unwrap().contains_key("b"));
    assert!(b_child.lock().unwrap().try_wait().unwrap().is_none());
    bridge.stop();
    assert!(b_child.lock().unwrap().try_wait().unwrap().is_some());
}

#[test]
fn stale_exit_cannot_remove_a_replacement_worker() {
    let bridge = Bridge::default();
    let first = worker();
    let first_child = first.child.clone();
    bridge.0.lock().unwrap().insert("same".into(), first);
    let replacement = worker();
    let replacement_child = replacement.child.clone();
    bridge.0.lock().unwrap().insert("same".into(), replacement);

    assert!(!remove_worker_if_current(&bridge.0, "same", &first_child));
    assert!(bridge.0.lock().unwrap().contains_key("same"));
    assert!(remove_worker_if_current(
        &bridge.0,
        "same",
        &replacement_child
    ));
    assert!(!bridge.0.lock().unwrap().contains_key("same"));

    if let Ok(mut child) = first_child.lock() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if let Ok(mut child) = replacement_child.lock() {
        let _ = child.kill();
        let _ = child.wait();
    };
}

#[test]
fn send_accepts_a_canonical_alias_for_an_existing_project_worker() {
    let bridge = Bridge::default();
    let root = temporary_root("bridge-alias");
    fs::create_dir_all(&root).unwrap();
    let alias = format!("{}/", root.display());
    let worker = worker();
    bridge.0.lock().unwrap().insert(
        alias,
        Worker {
            cwd: project(&root.to_string_lossy()).unwrap(),
            ..worker
        },
    );

    bridge
        .send(&root.to_string_lossy(), json!({"type":"get_state"}))
        .unwrap();
    bridge.stop();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn worker_key_matches_project_native_path_and_windows_path_variants() {
    let root = temporary_root("worker-key-native");
    let repo = root.join("RepoDir");
    fs::create_dir_all(&repo).unwrap();

    let project_cwd = project(&repo.to_string_lossy()).unwrap();
    let mut workers = HashMap::new();
    let mut owned = worker();
    owned.cwd = project_cwd.clone();
    workers.insert("conn-1".to_string(), owned);

    assert_eq!(
        worker_key(&workers, &repo.to_string_lossy()),
        Some("conn-1".to_string())
    );
    let verbatim = repo.canonicalize().unwrap().to_string_lossy().into_owned();
    assert_eq!(worker_key(&workers, &verbatim), Some("conn-1".to_string()));

    #[cfg(windows)]
    {
        let upper = project_cwd.to_string_lossy().to_uppercase();
        let lower = project_cwd.to_string_lossy().to_lowercase();
        let forward = project_cwd.to_string_lossy().replace('\\', "/");
        assert_eq!(worker_key(&workers, &upper), Some("conn-1".to_string()));
        assert_eq!(worker_key(&workers, &lower), Some("conn-1".to_string()));
        assert_eq!(worker_key(&workers, &forward), Some("conn-1".to_string()));
    }

    for (_, w) in workers {
        if let Ok(mut child) = w.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    let _ = fs::remove_dir_all(root);
}

#[test]
fn pi_is_executable_rejects_shebang_shims_on_windows() {
    let root = temporary_root("shebang-shim");
    fs::create_dir_all(&root).unwrap();
    let sh_shim = root.join("pi");
    fs::write(&sh_shim, "#!/bin/sh\nbasedir=$(dirname \"$0\")\n").unwrap();
    let node_shim = root.join("pi-node");
    fs::write(&node_shim, "#!/usr/bin/env node\nconsole.log(1)\n").unwrap();

    assert!(!pi_is_executable(&node_shim));
    if cfg!(windows) {
        assert!(!pi_is_executable(&sh_shim));
    } else {
        assert!(pi_is_executable(&sh_shim));
    }
    let _ = fs::remove_dir_all(root);
}

#[test]
fn remove_jsonl_files_clears_nested_session_history_only() {
    let root = temporary_root("clear-sessions");
    let nested = root.join("project");
    fs::create_dir_all(&nested).unwrap();
    fs::write(root.join("one.jsonl"), "{}").unwrap();
    fs::write(nested.join("two.jsonl"), "{}").unwrap();
    fs::write(nested.join("keep.txt"), "keep").unwrap();

    assert_eq!(remove_jsonl_files(&root).unwrap(), 2);
    assert!(!root.join("one.jsonl").exists());
    assert!(!nested.join("two.jsonl").exists());
    assert!(nested.join("keep.txt").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn bundled_manifest_fast_paths_verify_node_size_and_pi_version() {
    let root = temporary_root("manifest-fast-paths");
    let node_dir = root.join("node-runtime");
    let pi_dir = root.join("pi-runtime");
    fs::create_dir_all(&node_dir).unwrap();
    fs::create_dir_all(&pi_dir).unwrap();

    let node = node_dir.join("node");
    fs::write(&node, b"fake-node-binary").unwrap();
    fs::write(
        node_dir.join("runtime.json"),
        serde_json::json!({ "version": "22.20.0", "bytes": 16 }).to_string(),
    )
    .unwrap();
    assert_eq!(
        bundled_node_manifest_version(&node).as_deref(),
        Some("22.20.0")
    );

    // Mismatched byte size must reject the manifest and force a live probe.
    fs::write(
        node_dir.join("runtime.json"),
        serde_json::json!({ "version": "22.20.0", "bytes": 999 }).to_string(),
    )
    .unwrap();
    assert_eq!(bundled_node_manifest_version(&node), None);

    // Too-old Node version must also be rejected.
    fs::write(
        node_dir.join("runtime.json"),
        serde_json::json!({ "version": "20.10.0", "bytes": 16 }).to_string(),
    )
    .unwrap();
    assert_eq!(bundled_node_manifest_version(&node), None);

    let cli = pi_dir.join("cli.js");
    fs::write(&cli, "// cli").unwrap();
    fs::write(
        pi_dir.join("package.json"),
        serde_json::json!({ "name": "orbit-pi-runtime", "version": "1.9.0" }).to_string(),
    )
    .unwrap();
    let probe = bundled_pi_manifest_probe(&cli).expect("bundled pi manifest should resolve");
    assert!(probe.ok);
    assert_eq!(probe.version.as_deref(), Some("1.9.0"));

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn gui_extension_path_prefers_prebuilt_mjs_when_present_and_fresh() {
    let root = temporary_root("prebuilt-ext");
    let pi_dir = root.join("pi-runtime");
    let subagents_dir = root.join("subagents");
    fs::create_dir_all(&pi_dir).unwrap();
    fs::create_dir_all(&subagents_dir).unwrap();

    let ts_ext = root.join("gui-extension.ts");
    let ts_sub = subagents_dir.join("entry.ts");
    fs::write(&ts_ext, "export default function() {}").unwrap();
    fs::write(&ts_sub, "export default function() {}").unwrap();
    // Before bundling, falls back to TypeScript entry.
    assert_eq!(gui_extension_path(&root), ts_ext);
    assert_eq!(subagent_entry_path(&root), None);

    // After bundling, prefers pre-bundled ESM entries.
    let mjs_ext = pi_dir.join("gui-extension.mjs");
    let mjs_sub = pi_dir.join("subagent-entry.mjs");
    fs::write(&mjs_ext, "export default function() {}").unwrap();
    fs::write(&mjs_sub, "export default function() {}").unwrap();
    assert_eq!(gui_extension_path(&root), mjs_ext);
    assert_eq!(subagent_entry_path(&root).as_deref(), Some(mjs_sub.as_path()));

    fs::remove_dir_all(root).unwrap();
}
