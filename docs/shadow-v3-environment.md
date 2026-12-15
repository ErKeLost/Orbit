# V3 Worktree environment

V3 sessions launched by `pi_connect` prepare their environment before spawning Pi. Preparation failure stops launch; Orbit does not fall back to executing tools in Original Workspace. Legacy sessions that have not been migrated still use the legacy launch path.

## Files and dependencies

- Root `.env` and `.env.*` regular files are copied to each root's persistent worktree once. Existing destination files are never overwritten. These values are files, not automatically exported process environment variables.
- Other ignored files are opt-in through the existing `.worktreeinclude` Git-pattern rules. The source must be a Git checkout for this mechanism. Symlinks are not followed by that copier.
- Root `node_modules` is recursively copied, not hardlinked or symlinked to the source. Writable dependencies are independent between sessions. This can take significant disk space/time. Internal dependency symlinks are preserved; absolute internal links are retargeted to the private copy. Links escaping that dependency directory are rejected. This includes workspace/link dependencies that point back into Original Workspace.
- Nested package dependency directories are not auto-discovered. Use an authorized setup command to install monorepo dependencies privately. `.worktreeinclude` may copy regular ignored files but does not recreate symlinks.
- Private Shadow repository excludes keep local env files, node_modules and included ignored paths out of new checkpoints. They do not modify the user's real index, refs or Git config. Existing files already tracked in older Shadow history are not removed retroactively.
- External preparation records survive reconnects. A ready environment is not recopied or reinitialized. Session-specific edits are retained. Reconstructed/deleted worktrees need environment-record reset before preparing again.

## Optional initialization

There is no implicit `npm install` and no automatic execution of repository scripts. To opt in, create `.orbit/worktree-setup.json`:

```json
{
  "command": "npm ci",
  "dependencies": "setup",
  "timeoutSeconds": 120
}
```

`dependencies` is `copy` by default. `setup` skips dependency copying (useful for workspace symlinks) so the command can install dependencies inside the worktree. Set `ORBIT_WORKTREE_SETUP_ALLOW=1` in the **Orbit Host's environment** only after reviewing/trusting setup configurations in projects opened by that Host. Without authorization, a project declaring setup stops launch with an explanation. This host-wide opt-in is not a per-project permission UI.

Commands run in each root's worktree via `sh -c` on Unix or `cmd.exe` on Windows. Timeout defaults to 120 seconds, allowed range 1–600 seconds. Output goes to a local setup log outside the worktree, not the conversation. Logs may contain secrets; do not share them. Unix setup process groups are killed on completion/timeout; Windows uses taskkill /T (detached children are not guaranteed contained). A failed/interrupted script is recorded and not silently rerun. The error names its marker/log directory; inspect it and remove the preparation marker (and setup.log if retrying) before retrying. Partial files are preserved, not automatically rolled back.

## Path safeguards — not a sandbox

The Agent receives source→worktree mappings in its system prompt. Known file-tool path fields are boundary-aware routed; content, exact edit text, search expressions and scripts are never rewritten. Structured edit/write calls reject paths outside mapped worktrees, Git metadata, symlink traversal and hardlinked files. Recognizable source-root paths in shell commands (including user bash) are rejected rather than rewriting program source.

These are **accident protections, not OS isolation**. Arbitrary shell/code/custom tools, computed paths, subprocesses, races after preflight and user extensions can bypass them. Reads outside worktrees remain possible. Setup code has the Host user's permissions. No container, network sandbox, filesystem permission boundary, or secret-read isolation is claimed.

Inherited child agents use the prepared parent worktrees. Separate `workspace: branch` children are rejected by V3 tool preflight until independent child environment/root mapping exists. Role-level indirect branch configuration remains outside a strong security boundary.
