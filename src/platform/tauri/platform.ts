/**
 * Platform facts for Tauri surfaces. `IS_MAC` / `IS_WIN` / `MOD` come from
 * `lib/platform` (one definition); the rest describe the glass/blur support
 * this build ships with.
 */

export { IS_MAC, IS_WIN, MOD } from "../../lib/platform";

/** Native desktop blur on macOS/Windows; transparency-only glass on Linux. */

