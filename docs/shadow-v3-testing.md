# Shadow V3 runtime verification

## Verified in this change

On macOS arm64 with bundled Pi 1.9.0, the final isolated desktop test completed
twice consecutively, with each `result.json` reporting `ok: true` (`tKTosw` and
`GuSdsN` fixture directories). The legacy transcript,
new/switch routing, two-root sync, same-Run conflict repair, turn diff, and
closed-session deletion assertions all passed.

The full Rust suite passed **618 tests** (9 ignored); the explicitly enabled
real-Pi IPC test also passed. Bun passed **1225 tests** (1 skipped), Vitest
passed **563 tests**, the three TypeScript checks passed, Clippy passed with
warnings denied, and the Vite production build completed (large-chunk warnings
remain). These are verification results for the current change, not a claim
that every V3 feature or release platform is complete.

## Real desktop fixture (macOS)

```sh
ORBIT_NODE_PATH=/absolute/path/to/standalone/node \
  node scripts/e2e-shadow-v3-desktop.mjs
```

Requires the desktop build toolchain, Bun, Git and a standalone Node >=22.19.
Homebrew's small dynamically linked Node launcher is **not** a redistributable
runtime: copying it into the Orbit Agent app loses its `@rpath/libnode` dependency.
Use an official standalone Node binary or the standalone runtime from an installed
Orbit package. This requirement applies to building the runtime bundle too.

The command starts a real CEF desktop window with an isolated app identifier,
agent directory, browser profile, original workspace and extra root. The window
loads a dedicated test page using the production frontend session/connection
modules. It does not replace `index.html`, touch the user's configured providers,
or stop the installed Orbit instance. Only the model HTTP endpoint is a local,
deterministic fixture. It is not a real-provider/model-quality test or a
click-by-click UI usability test.

Covered assertions:

- Open a legacy JSONL using the desktop Host, preserving transcript identity and history.
- Confirm actual Pi `pwd` is the persistent worktree, and listing remains under the original project.
- Activate the opened connection before invoking session-level frontend commands.
  A low-level `openWorkspaceConnection` alone is deliberately not foreground activation;
  calling `changeSession` with no projected cwd/connection produces “项目尚未连接”.
- New-session and switch-session route through new Host-owned workers.
- Reopening the legacy transcript uses the same physical worktree.
- Two actual Pi workers run concurrently against the same logical project.
- Both roots sync, and the conflicting worker receives a materialized conflict,
  repairs it in the same transcript and Run, and synchronizes the result.
- The V3 turn-diff API reports the resulting file delta.
- Closing then deleting a merged session removes its V3 workspace metadata.

The command writes `desktop.log` and `result.json` beneath a unique
`work/shadow-v3-e2e-*` directory. Fixtures and isolated app data are intentionally
retained for diagnosis. A passing process exits 0; failure/timeout exits nonzero.
`ORBIT_E2E_PORT` changes the default Vite port (15291).

## Real Pi / Rust IPC fixture

```sh
ORBIT_NODE_PATH=/absolute/path/to/standalone/node node scripts/bundle-pi.mjs
cd src-tauri
cargo test --locked --lib real_pi_rpc_v3_session_lifecycle -- --ignored --nocapture
```

This runs the bundled Pi CLI and production extension against the real Rust
loopback IPC dispatch and Shadow Git implementation. It does not create a
desktop window or exercise frontend connection routing. It checks migrated
history, worktree cwd, parallel sessions, normal completion without extra model
inference, conflict materialization/repair using a single Run ID, and reopen.

## Backend regression checks

```sh
cd src-tauri
cargo test --locked --lib shadow_v3
```

Includes interrupted multi-root ref updates and partially synchronized original
workspaces, preservation of external edits, journal replay/idempotence,
cancelled-run residue, isolated historical filesystem forks, deletion guards,
and private environment files. Passing these tests does not establish complete
Undo/Promote UX, all crash points, Windows compatibility, or release readiness.
