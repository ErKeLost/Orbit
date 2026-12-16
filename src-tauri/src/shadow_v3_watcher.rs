//! Lightweight file-watcher state for Shadow Git V3 Original Workspace
//! reconciliation. Callbacks only update in-memory generations/paths; Git
//! captures, merges and syncs run later under the V3 lifecycle lock.

use notify::{recommended_watcher, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Component, Path};
use std::sync::{Mutex, OnceLock};

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".cache",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub root_id: String,
    pub change_generation: u64,
    pub reconciled_generation: u64,
    pub watcher_healthy: bool,
    pub requires_full_scan: bool,
    pub pending_paths: Vec<String>,
}

struct Entry {
    root_id: String,
    change_generation: u64,
    reconciled_generation: u64,
    watcher_healthy: bool,
    requires_full_scan: bool,
    pending_paths: BTreeSet<String>,
    tracked_ignored: HashSet<String>,
    watcher: Option<RecommendedWatcher>,
}

static REGISTRY: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, Entry>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn root_key(root: &Path) -> String {
    root.to_string_lossy().replace('\\', "/").to_lowercase()
}

fn is_ignored_relative(relative: &Path) -> bool {
    relative.components().any(|component| match component {
        Component::Normal(name) => IGNORED_DIRS
            .iter()
            .any(|ignored| name.to_string_lossy().eq_ignore_ascii_case(ignored)),
        _ => false,
    })
}

fn has_git_component(relative: &Path) -> bool {
    relative.components().any(|component| match component {
        Component::Normal(name) => name.to_string_lossy().eq_ignore_ascii_case(".git"),
        _ => false,
    })
}

fn normalized_relative(relative: &Path) -> String {
    relative.to_string_lossy().replace('\\', "/")
}

fn tracked_ignored(entry: &Entry, relative: &str) -> bool {
    entry.tracked_ignored.contains(relative)
        || entry
            .tracked_ignored
            .iter()
            .any(|tracked| tracked.strip_prefix(relative).is_some_and(|tail| tail.starts_with('/')))
}

fn apply_event(key: &str, root: &Path, result: Result<Event, notify::Error>) {
    let Ok(mut map) = registry().lock() else { return };
    let Some(entry) = map.get_mut(key) else { return };
    let Ok(event) = result else {
        // An overflow, backend error or deleted root makes the generation
        // untrustworthy until a full capture and watcher restart.
        entry.watcher_healthy = false;
        entry.requires_full_scan = true;
        entry.change_generation = entry.change_generation.saturating_add(1);
        return;
    };
    let mut relevant = false;
    let mut full_scan = event.need_rescan() || event.paths.is_empty();
    if matches!(event.kind, EventKind::Access(_)) {
        return;
    }
    for path in &event.paths {
        let Ok(relative) = path.strip_prefix(root) else {
            full_scan = true;
            relevant = true;
            continue;
        };
        if has_git_component(relative) {
            continue;
        }
        let rel = normalized_relative(relative);
        let is_gitignore = relative
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(".gitignore"));
        if is_gitignore {
            // Ignore rules changed: previously ignored files may now be
            // tracked, so a full capture is required.
            full_scan = true;
            relevant = true;
            if !rel.is_empty() {
                entry.pending_paths.insert(rel);
            }
            continue;
        }
        if is_ignored_relative(relative) && !tracked_ignored(entry, &rel) {
            // Ignore noisy dependency/build directories unless Shadow Main
            // actually tracks a file below them.
            continue;
        }
        relevant = true;
        if !rel.is_empty() {
            entry.pending_paths.insert(rel);
        } else {
            full_scan = true;
        }
    }
    if relevant {
        entry.change_generation = entry.change_generation.saturating_add(1);
        entry.requires_full_scan |= full_scan;
    }
}

/// Ensure a recursive OS watcher exists for `root`. A newly-created or
/// restarted watcher always starts with a full-scan requirement; generation
/// zero is never trusted as fresh state.
pub(crate) fn ensure_watcher(root: &Path) -> Result<(), String> {
    let key = root_key(root);
    let needs_watcher = {
        let Ok(map) = registry().lock() else { return Err("watcher registry lock poisoned".into()) };
        !map.get(&key).is_some_and(|entry| entry.watcher.is_some() && entry.watcher_healthy)
    };
    if !needs_watcher {
        return Ok(());
    }
    {
        let mut map = registry().lock().map_err(|_| "watcher registry lock poisoned".to_string())?;
        let entry = map.entry(key.clone()).or_insert_with(|| Entry {
            root_id: key.clone(),
            change_generation: 0,
            reconciled_generation: 0,
            watcher_healthy: false,
            requires_full_scan: true,
            pending_paths: BTreeSet::new(),
            tracked_ignored: HashSet::new(),
            watcher: None,
        });
        // Drop the broken handle before registering a replacement.
        entry.watcher = None;
        entry.watcher_healthy = false;
        entry.requires_full_scan = true;
    }
    let callback_key = key.clone();
    let callback_root = root.to_path_buf();
    let mut watcher = recommended_watcher(move |result| {
        apply_event(&callback_key, &callback_root, result);
    })
    .map_err(|error| format!("无法创建文件监听器：{error}"))?;
    if let Err(error) = watcher.watch(root, RecursiveMode::Recursive) {
        mark_failure(root);
        return Err(format!("无法监听 Original Workspace {}：{error}", root.display()));
    }
    {
        let mut map = registry().lock().map_err(|_| "watcher registry lock poisoned".to_string())?;
        let entry = map.get_mut(&key).ok_or_else(|| "watcher state missing".to_string())?;
        entry.watcher = Some(watcher);
        entry.watcher_healthy = true;
        entry.requires_full_scan = true;
        entry.change_generation = entry.change_generation.saturating_add(1);
    }
    Ok(())
}

pub(crate) fn mark_failure(root: &Path) {
    let key = root_key(root);
    if let Ok(mut map) = registry().lock() {
        if let Some(entry) = map.get_mut(&key) {
            entry.watcher_healthy = false;
            entry.requires_full_scan = true;
            entry.change_generation = entry.change_generation.saturating_add(1);
        }
    }
}

#[allow(dead_code)]
pub(crate) fn force_full_scan(root: &Path) {
    let key = root_key(root);
    if let Ok(mut map) = registry().lock() {
        if let Some(entry) = map.get_mut(&key) {
            entry.requires_full_scan = true;
            entry.change_generation = entry.change_generation.saturating_add(1);
        }
    }
}

pub(crate) fn set_tracked_ignored(root: &Path, tracked: impl IntoIterator<Item = String>) {
    let key = root_key(root);
    if let Ok(mut map) = registry().lock() {
        if let Some(entry) = map.get_mut(&key) {
            entry.tracked_ignored = tracked
                .into_iter()
                .map(|path| path.replace('\\', "/"))
                .filter(|path| is_ignored_relative(Path::new(path)))
                .collect();
        }
    }
}

pub(crate) fn snapshot(root: &Path) -> Option<WorkspaceSnapshot> {
    let key = root_key(root);
    let map = registry().lock().ok()?;
    let entry = map.get(&key)?;
    Some(WorkspaceSnapshot {
        root_id: entry.root_id.clone(),
        change_generation: entry.change_generation,
        reconciled_generation: entry.reconciled_generation,
        watcher_healthy: entry.watcher_healthy,
        requires_full_scan: entry.requires_full_scan,
        pending_paths: entry.pending_paths.iter().cloned().collect(),
    })
}

/// True only when the watcher is healthy, no full scan is required, and every
/// event seen so far has already been reconciled.
pub(crate) fn is_fresh(root: &Path) -> bool {
    snapshot(root).is_some_and(|state| {
        state.watcher_healthy
            && !state.requires_full_scan
            && state.reconciled_generation > 0
            && state.change_generation == state.reconciled_generation
    })
}

/// Mark the generation captured before a successful reconciliation. Events
/// that arrived while Git was running keep `change_generation` ahead, so the
/// next lifecycle boundary processes them instead of losing the update.
pub(crate) fn mark_reconciled(root: &Path, captured_generation: u64) {
    let key = root_key(root);
    if let Ok(mut map) = registry().lock() {
        if let Some(entry) = map.get_mut(&key) {
            if captured_generation > entry.reconciled_generation {
                entry.reconciled_generation = captured_generation;
            }
            if entry.change_generation == captured_generation && entry.watcher_healthy {
                entry.requires_full_scan = false;
                entry.pending_paths.clear();
            } else if entry.watcher_healthy && captured_generation >= entry.reconciled_generation {
                // The captured tree is now a trusted full snapshot; events
                // newer than the captured generation remain pending via the
                // generation gap above.
                entry.requires_full_scan = false;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{Duration, Instant};

    fn wait_until(mut predicate: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if predicate() {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(predicate(), "watcher did not observe expected event before timeout");
    }

    #[test]
    fn watcher_failure_forces_full_scan_and_restarts_cleanly() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        ensure_watcher(&root).unwrap();
        let initial = snapshot(&root).unwrap();
        mark_reconciled(&root, initial.change_generation);
        assert!(is_fresh(&root));
        mark_failure(&root);
        let failed = snapshot(&root).unwrap();
        assert!(!failed.watcher_healthy);
        assert!(failed.requires_full_scan);
        assert!(!is_fresh(&root));
        ensure_watcher(&root).unwrap();
        let restarted = snapshot(&root).unwrap();
        assert!(restarted.watcher_healthy);
        assert!(restarted.requires_full_scan);
        assert!(restarted.change_generation > failed.change_generation);
        mark_reconciled(&root, restarted.change_generation);
        assert!(is_fresh(&root));
    }

    #[test]
    fn watcher_generations_filter_ignored_and_rescan_gitignore() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        let root = fs::canonicalize(root).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(root.join("src/a.txt"), "before\n").unwrap();
        ensure_watcher(&root).unwrap();
        set_tracked_ignored(&root, vec!["node_modules/tracked.txt".into()]);
        let initial = snapshot(&root).unwrap();
        assert!(initial.requires_full_scan);
        mark_reconciled(&root, initial.change_generation);

        fs::write(root.join("src/a.txt"), "after\n").unwrap();
        wait_until(|| snapshot(&root).unwrap().change_generation > initial.change_generation);
        let after_edit = snapshot(&root).unwrap();
        assert!(after_edit.pending_paths.iter().any(|path| path == "src/a.txt"));
        mark_reconciled(&root, after_edit.change_generation);

        fs::write(root.join("node_modules/pkg/ignored.js"), "ignored\n").unwrap();
        std::thread::sleep(Duration::from_millis(250));
        assert_eq!(snapshot(&root).unwrap().change_generation, after_edit.change_generation);

        // A file under node_modules that Shadow Main actually tracks must not
        // be dropped by the ignored-directory filter.
        fs::write(root.join("node_modules/tracked.txt"), "tracked\n").unwrap();
        wait_until(|| snapshot(&root).unwrap().change_generation > after_edit.change_generation);
        let tracked_edit = snapshot(&root).unwrap();
        assert!(tracked_edit.pending_paths.iter().any(|path| path == "node_modules/tracked.txt"));
        mark_reconciled(&root, tracked_edit.change_generation);

        fs::write(root.join(".gitignore"), "ignored.txt\nother.txt\n").unwrap();
        wait_until(|| snapshot(&root).unwrap().requires_full_scan);
        let gitignore = snapshot(&root).unwrap();
        assert!(gitignore.change_generation > after_edit.change_generation);
        assert!(gitignore.pending_paths.iter().any(|path| path.ends_with(".gitignore")));
    }
}
