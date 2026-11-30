use serde::Serialize;
use std::process::Command;

use crate::github_inbox::resolve_gui_binary;

/// Whether the optional local review CLI is usable from the app.
///
/// CodeRabbit is not a dependency: the Review pane carries its own multi-pass
/// protocol. When `coderabbit` is installed *and* authenticated, the review
/// prompt tells the agent to call it as a second opinion, so the settings page
/// has to be able to say which of those is true instead of guessing.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodeRabbitStatus {
    pub installed: bool,
    pub authenticated: bool,
}

#[tauri::command]
pub async fn coderabbit_status() -> Result<CodeRabbitStatus, String> {
    tauri::async_runtime::spawn_blocking(coderabbit_status_for)
        .await
        .map_err(|error| error.to_string())
}

fn coderabbit_status_for() -> CodeRabbitStatus {
    let Some(program) = resolve_gui_binary("coderabbit") else {
        return CodeRabbitStatus {
            installed: false,
            authenticated: false,
        };
    };
    let mut cmd = Command::new(&program);
    cmd.args(["auth", "status"])
        .env("NO_COLOR", "1")
        .env("CI", "1")
        .env("TERM", "dumb");
    crate::hide_window_console(&mut cmd);
    let authenticated = cmd
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    CodeRabbitStatus {
        installed: true,
        authenticated,
    }
}
