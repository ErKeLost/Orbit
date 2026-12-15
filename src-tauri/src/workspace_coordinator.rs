//! Workspace-level write ownership for coordinated Orbit agents.
//!
//! One workspace is a canonical set of project roots. Two sessions can operate
//! on the same physical workspace (same roots) or on overlapping multi-root
//! projects; they must not interleave controlled writes. Locks are process
//! memory in the single Orbit Host (the app is single-instance), keyed by
//! canonical root paths so equivalent paths share one workspace and independent
//! Git worktrees stay independent.
//!
//! Acquisition is deliberately non-blocking: callers fail fast with
//! `WORKSPACE_BUSY` and abort their run instead of waiting.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLockOwner {
    pub workspace_id: String,
    pub session_id: String,
    pub run_id: String,
    pub iteration_id: String,
    pub acquired_at: u64,
}

/// Identity supplied by a caller that does not know the derived workspace id
/// or acquisition timestamp yet.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockOwnerInput {
    pub session_id: String,
    pub run_id: String,
    pub iteration_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquireResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<WorkspaceLockOwner>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder: Option<WorkspaceLockOwner>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_root: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockStatus {
    pub workspace_id: String,
    pub locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<WorkspaceLockOwner>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseResult {
    pub released: bool,
}

#[derive(Debug, Clone)]
struct ActiveLock {
    owner: WorkspaceLockOwner,
    roots: Vec<String>,
    connection_id: Option<String>,
}

#[derive(Default)]
struct CoordinatorState {
    /// `workspace_id + "\0" + session_id + "\0" + run_id + "\0" + iteration_id`
    active: HashMap<String, ActiveLock>,
    /// canonical root key -> owner key
    by_root: HashMap<String, String>,
    /// workspace id -> canonical roots, learned on first acquisition so editor
    /// saves can participate in the same workspace lock.
    known_workspaces: HashMap<String, Vec<String>>,
}

pub struct WorkspaceCoordinator {
    state: Mutex<CoordinatorState>,
}

static COORDINATOR: OnceLock<WorkspaceCoordinator> = OnceLock::new();

pub(crate) fn coordinator() -> &'static WorkspaceCoordinator {
    COORDINATOR.get_or_init(WorkspaceCoordinator::new)
}

impl Default for WorkspaceCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkspaceCoordinator {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(CoordinatorState::default()),
        }
    }

    /// Non-blocking acquisition of all roots atomically. Idempotent for the
    /// same workspace + iteration. Overlapping root sets held by another
    /// iteration return `WORKSPACE_BUSY` without acquiring any root.
    pub fn try_acquire(
        &self,
        paths: &[PathBuf],
        input: &LockOwnerInput,
        connection_id: Option<&str>,
    ) -> AcquireResult {
        let resolved = match resolve_roots(paths) {
            Ok(value) => value,
            Err(message) => {
                return AcquireResult {
                    ok: false,
                    workspace_id: None,
                    roots: None,
                    owner: None,
                    code: Some("INVALID_WORKSPACE".into()),
                    message: Some(message),
                    holder: None,
                    conflict_root: None,
                }
            }
        };
        if input.session_id.trim().is_empty()
            || input.run_id.trim().is_empty()
            || input.iteration_id.trim().is_empty()
        {
            return AcquireResult {
                ok: false,
                workspace_id: None,
                roots: None,
                owner: None,
                code: Some("INVALID_OWNER".into()),
                message: Some("锁归属缺少 sessionId / runId / iterationId".into()),
                holder: None,
                conflict_root: None,
            };
        }
        let workspace_id = workspace_id_for(&resolved.keys);
        let owner_key = owner_key(&workspace_id, &input.session_id, &input.run_id, &input.iteration_id);
        let display_roots = resolved.display.clone();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .known_workspaces
            .entry(workspace_id.clone())
            .or_insert_with(|| display_roots.clone());
        if let Some(existing) = state.active.get(&owner_key) {
            return AcquireResult {
                ok: true,
                workspace_id: Some(existing.owner.workspace_id.clone()),
                roots: Some(existing.roots.clone()),
                owner: Some(existing.owner.clone()),
                code: None,
                message: None,
                holder: None,
                conflict_root: None,
            };
        }
        for active in state.active.values() {
            for held in &active.roots {
                let held_key = root_key(Path::new(held));
                for root in &resolved.display {
                    if root_keys_overlap(&root_key(Path::new(root)), &held_key) {
                        return AcquireResult {
                            ok: false,
                            workspace_id: Some(workspace_id),
                            roots: Some(display_roots),
                            owner: None,
                            code: Some("WORKSPACE_BUSY".into()),
                            message: Some(
                                "The workspace is currently being modified by another agent. Please try again shortly."
                                    .into(),
                            ),
                            holder: Some(active.owner.clone()),
                            conflict_root: Some(root.clone()),
                        };
                    }
                }
            }
        }
        let owner = WorkspaceLockOwner {
            workspace_id: workspace_id.clone(),
            session_id: input.session_id.clone(),
            run_id: input.run_id.clone(),
            iteration_id: input.iteration_id.clone(),
            acquired_at: now_ms(),
        };
        let active = ActiveLock {
            owner: owner.clone(),
            roots: display_roots.clone(),
            connection_id: connection_id.map(str::to_owned),
        };
        for key in &resolved.keys {
            state.by_root.insert(key.clone(), owner_key.clone());
        }
        state.active.insert(owner_key, active);
        AcquireResult {
            ok: true,
            workspace_id: Some(workspace_id),
            roots: Some(display_roots),
            owner: Some(owner),
            code: None,
            message: None,
            holder: None,
            conflict_root: None,
        }
    }

    /// Release only when the caller is the current owner. Idempotent.
    pub fn release(&self, owner: &WorkspaceLockOwner) -> ReleaseResult {
        let owner_key = owner_key(
            &owner.workspace_id,
            &owner.session_id,
            &owner.run_id,
            &owner.iteration_id,
        );
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(active) = state.active.remove(&owner_key) else {
            return ReleaseResult { released: false };
        };
        for root in &active.roots {
            let root_key = root_key(Path::new(root));
            if state.by_root.get(&root_key).is_some_and(|key| key == &owner_key) {
                state.by_root.remove(&root_key);
            }
        }
        ReleaseResult { released: true }
    }

    pub fn status(&self, workspace_id: &str) -> LockStatus {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for active in state.active.values() {
            if active.owner.workspace_id == workspace_id {
                return LockStatus {
                    workspace_id: workspace_id.to_string(),
                    locked: true,
                    owner: Some(active.owner.clone()),
                    roots: active.roots.clone(),
                };
            }
        }
        LockStatus {
            workspace_id: workspace_id.to_string(),
            locked: false,
            owner: None,
            roots: Vec::new(),
        }
    }

    pub fn status_for_roots(&self, paths: &[PathBuf]) -> Result<LockStatus, String> {
        let resolved = resolve_roots(paths)?;
        Ok(self.status(&workspace_id_for(&resolved.keys)))
    }

    /// Whether this owner identity currently owns *some* active workspace.
    /// Used to distinguish a lost lock from a workspace path that disappeared
    /// between lock acquisition and capture (the latter is a capture failure,
    /// not contention).
    pub fn owns_active_lock(&self, owner: &WorkspaceLockOwner) -> bool {
        let key = owner_key(
            &owner.workspace_id,
            &owner.session_id,
            &owner.run_id,
            &owner.iteration_id,
        );
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .active
            .get(&key)
            .is_some_and(|active| active.owner.workspace_id == owner.workspace_id)
    }

    /// Verify a caller still owns the exact workspace it is about to capture.
    pub fn verify_owner(&self, owner: &WorkspaceLockOwner, paths: &[PathBuf]) -> Result<(), String> {
        let resolved = resolve_roots(paths)?;
        let expected_workspace = workspace_id_for(&resolved.keys);
        if owner.workspace_id != expected_workspace {
            return Err("LOCK_NOT_HELD: workspace 不匹配".into());
        }
        let owner_key = owner_key(
            &owner.workspace_id,
            &owner.session_id,
            &owner.run_id,
            &owner.iteration_id,
        );
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for key in &resolved.keys {
            if state.by_root.get(key) != Some(&owner_key) {
                return Err("LOCK_NOT_HELD: 当前 iteration 没有持有该 workspace 锁".into());
            }
        }
        Ok(())
    }

    /// Find the coordinated workspace that contains `path`, if this Host has
    /// seen it. Used by Orbit editor saves so they take the same workspace
    /// write lock as agent iterations.
    pub fn workspace_roots_for_path(&self, path: &Path) -> Option<Vec<PathBuf>> {
        let canonical = dunce::canonicalize(path).ok()?;
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut best: Option<(usize, Vec<PathBuf>)> = None;
        for roots in state.known_workspaces.values() {
            for root in roots {
                let root_path = PathBuf::from(root);
                let matches = canonical == root_path || canonical.starts_with(&root_path);
                if !matches {
                    continue;
                }
                let depth = root_path.components().count();
                if best.as_ref().is_none_or(|(best_depth, _)| depth > *best_depth) {
                    best = Some((
                        depth,
                        roots.iter().map(PathBuf::from).collect::<Vec<_>>(),
                    ));
                }
            }
        }
        best.map(|(_, roots)| roots)
    }

    /// Cleanup after a Pi worker exits or is stopped. Only removes locks owned
    /// by that connection; other connections sharing the workspace stay intact.
    pub fn release_connection(&self, connection_id: &str) -> usize {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let keys: Vec<String> = state
            .active
            .iter()
            .filter(|(_, active)| active.connection_id.as_deref() == Some(connection_id))
            .map(|(key, _)| key.clone())
            .collect();
        let mut released = 0;
        for key in keys {
            if let Some(active) = state.active.remove(&key) {
                for root in &active.roots {
                    let root_key = root_key(Path::new(root));
                    if state.by_root.get(&root_key).is_some_and(|value| value == &key) {
                        state.by_root.remove(&root_key);
                    }
                }
                released += 1;
            }
        }
        released
    }
}

struct ResolvedRoots {
    keys: Vec<String>,
    display: Vec<String>,
}

fn resolve_roots(paths: &[PathBuf]) -> Result<ResolvedRoots, String> {
    if paths.is_empty() {
        return Err("workspace 至少需要一个 root".into());
    }
    let mut seen = HashMap::new();
    for raw in paths {
        let expanded = crate::git::expand_home(&raw.to_string_lossy());
        let absolute = if expanded.is_relative() {
            std::env::current_dir()
                .map_err(|error| format!("无法解析相对路径：{error}"))?
                .join(expanded)
        } else {
            expanded
        };
        let canonical = dunce::canonicalize(&absolute)
            .map_err(|error| format!("workspace root 不可用 {}：{error}", absolute.display()))?;
        if !canonical.is_dir() {
            return Err(format!("workspace root 不是目录：{}", canonical.display()));
        }
        let key = root_key(&canonical);
        seen.entry(key).or_insert(canonical);
    }
    let mut entries: Vec<(String, PathBuf)> = seen.into_iter().collect();
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    let keys = entries.iter().map(|(key, _)| key.clone()).collect();
    let display = entries
        .iter()
        .map(|(_, path)| path.to_string_lossy().into_owned())
        .collect();
    Ok(ResolvedRoots { keys, display })
}

fn root_keys_overlap(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    let prefix = |base: &str| {
        if base.ends_with('/') {
            base.to_string()
        } else {
            format!("{base}/")
        }
    };
    left.starts_with(&prefix(right)) || right.starts_with(&prefix(left))
}

fn root_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

fn workspace_id_for(keys: &[String]) -> String {
    format!("ws_{:016x}", fnv1a64(keys.join("\n").as_bytes()))
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn owner_key(workspace_id: &str, session_id: &str, run_id: &str, iteration_id: &str) -> String {
    format!("{workspace_id}\0{session_id}\0{run_id}\0{iteration_id}")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(session: &str, run: &str, iteration: &str) -> LockOwnerInput {
        LockOwnerInput {
            session_id: session.into(),
            run_id: run.into(),
            iteration_id: iteration.into(),
        }
    }

    fn workspace(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "orbit-workspace-coordinator-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn same_workspace_conflicts_and_owner_identity_matters() {
        let root = workspace("same");
        let coordinator = WorkspaceCoordinator::new();
        let first = coordinator.try_acquire(&[root.clone()], &owner("s1", "r1", "i1"), Some("c1"));
        assert!(first.ok);
        let second = coordinator.try_acquire(&[root.clone()], &owner("s2", "r2", "i2"), Some("c2"));
        assert!(!second.ok);
        assert_eq!(second.code.as_deref(), Some("WORKSPACE_BUSY"));
        assert_eq!(second.holder.unwrap().session_id, "s1");

        // Same iteration is idempotent.
        let repeat = coordinator.try_acquire(&[root.clone()], &owner("s1", "r1", "i1"), Some("c1"));
        assert!(repeat.ok);
        assert_eq!(repeat.workspace_id, first.workspace_id);

        // Another owner cannot release.
        let wrong = WorkspaceLockOwner {
            workspace_id: first.workspace_id.clone().unwrap(),
            session_id: "s2".into(),
            run_id: "r2".into(),
            iteration_id: "i2".into(),
            acquired_at: 0,
        };
        assert!(!coordinator.release(&wrong).released);
        let first_owner = first.owner.clone().unwrap();
        assert!(coordinator.release(&first_owner).released);
        assert!(!coordinator.release(&first_owner).released);
        assert!(coordinator
            .try_acquire(&[root.clone()], &owner("s2", "r2", "i2"), Some("c2"))
            .ok);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn equivalent_paths_and_symlinks_share_a_lock() {
        let root = workspace("equiv");
        let link_parent = std::env::temp_dir().join(format!(
            "orbit-workspace-link-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&link_parent).unwrap();
        let link = link_parent.join("alias");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, &link).unwrap();
        #[cfg(not(unix))]
        let link = root.clone();

        let coordinator = WorkspaceCoordinator::new();
        let first = coordinator.try_acquire(&[root.clone()], &owner("s1", "r1", "i1"), None);
        assert!(first.ok);
        let second = coordinator.try_acquire(&[link.clone()], &owner("s2", "r2", "i2"), None);
        assert!(!second.ok);
        assert_eq!(second.workspace_id, first.workspace_id);
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(link_parent);
    }

    #[test]
    fn multi_root_overlap_conflicts_atomically_and_worktrees_are_independent() {
        let root_a = workspace("multi-a");
        let root_b = workspace("multi-b");
        let root_c = workspace("multi-c");
        let coordinator = WorkspaceCoordinator::new();
        let first = coordinator.try_acquire(
            &[root_a.clone(), root_b.clone()],
            &owner("s1", "r1", "i1"),
            None,
        );
        assert!(first.ok);
        let overlapping = coordinator.try_acquire(
            &[root_b.clone(), root_c.clone()],
            &owner("s2", "r2", "i2"),
            None,
        );
        assert!(!overlapping.ok);
        assert_eq!(overlapping.code.as_deref(), Some("WORKSPACE_BUSY"));
        let canonical_b = dunce::canonicalize(&root_b).unwrap();
        assert_eq!(
            overlapping.conflict_root.as_deref(),
            Some(canonical_b.to_string_lossy().as_ref())
        );
        // root_c must not have been partially acquired.
        let only_c = coordinator.try_acquire(&[root_c.clone()], &owner("s3", "r3", "i3"), None);
        assert!(only_c.ok);
        // A nested root also overlaps an ancestor root.
        let nested = root_b.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let nested_conflict = coordinator.try_acquire(&[nested.clone()], &owner("s5", "r5", "i5"), None);
        assert!(!nested_conflict.ok);
        assert_eq!(nested_conflict.code.as_deref(), Some("WORKSPACE_BUSY"));
        // Independent worktree root can be acquired while others are held.
        let worktree = workspace("worktree");
        let independent =
            coordinator.try_acquire(&[worktree.clone()], &owner("s4", "r4", "i4"), None);
        assert!(independent.ok);
        assert_ne!(independent.workspace_id, first.workspace_id);
        for path in [root_a, root_b, root_c, worktree] {
            let _ = std::fs::remove_dir_all(path);
        }
    }

    #[test]
    fn known_workspace_paths_can_be_found_for_editor_saves() {
        let root_a = workspace("editor-a");
        let root_b = workspace("editor-b");
        let coordinator = WorkspaceCoordinator::new();
        let acquired = coordinator.try_acquire(
            &[root_a.clone(), root_b.clone()],
            &owner("s1", "r1", "i1"),
            None,
        );
        assert!(acquired.ok);
        let nested = root_a.join("src").join("main.ts");
        std::fs::create_dir_all(nested.parent().unwrap()).unwrap();
        std::fs::write(&nested, "old").unwrap();
        let found = coordinator.workspace_roots_for_path(&nested).unwrap();
        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|path| dunce::canonicalize(path).unwrap() == dunce::canonicalize(&root_a).unwrap()));
        let _ = std::fs::remove_dir_all(root_a);
        let _ = std::fs::remove_dir_all(root_b);
    }

    #[test]
    fn acquired_lock_can_be_verified_and_released_by_connection() {
        let root = workspace("verify");
        let coordinator = WorkspaceCoordinator::new();
        let acquired = coordinator.try_acquire(&[root.clone()], &owner("s1", "r1", "i1"), Some("conn-1"));
        assert!(acquired.ok);
        let lock_owner = acquired.owner.clone().unwrap();
        assert!(coordinator.verify_owner(&lock_owner, &[root.clone()]).is_ok());
        let mut other_owner = lock_owner.clone();
        other_owner.iteration_id = "other".into();
        assert!(coordinator.verify_owner(&other_owner, &[root.clone()]).is_err());
        assert_eq!(coordinator.release_connection("conn-1"), 1);
        assert!(!coordinator.status(&acquired.workspace_id.unwrap()).locked);
        assert!(coordinator
            .try_acquire(&[root.clone()], &owner("s2", "r2", "i2"), None)
            .ok);
        let _ = std::fs::remove_dir_all(root);
    }
}
