//! Composer attachments: files on the clipboard, dragged images read as base64,
//! and generated images written back to a user-chosen path.
use serde_json::{json, Value};
use std::process::Command;

/// Absolute paths of files currently on the clipboard (Finder ⌘C → composer ⌘V).
/// Each platform reads its native pasteboard; an empty clipboard yields [].
#[tauri::command(async)]
pub fn clipboard_file_paths() -> Vec<String> {
    #[cfg(target_os = "windows")]
    if let Some(paths) = crate::windows::clipboard_file_drop_list() {
        return paths;
    }

    let (program, args) = if cfg!(target_os = "macos") {
        let script = "on run\n  set out to \"\"\n  try\n    set theItems to the clipboard as «class furl»\n    if class of theItems is list then\n      repeat with p in theItems\n        set out to out & POSIX path of p & linefeed\n      end repeat\n    else\n      set out to POSIX path of theItems & linefeed\n    end if\n  end try\n  return out\nend run";
        (
            "/usr/bin/osascript",
            vec!["-e".to_string(), script.to_string()],
        )
    } else if cfg!(target_os = "windows") {
        (
            "powershell",
            vec![
                "-NoProfile".to_string(),
                "-Command".to_string(),
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }".to_string(),
            ],
        )
    } else {
        (
            "xclip",
            vec![
                "-o".to_string(),
                "-selection".to_string(),
                "clipboard".to_string(),
                "-t".to_string(),
                "text/uri-list".to_string(),
            ],
        )
    };
    let mut command = Command::new(program);
    command.args(args);
    crate::hide_window_console(&mut command);
    let Ok(output) = command.output() else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(parse_clipboard_path_line)
        .collect()
}

fn parse_clipboard_path_line(line: &str) -> Option<String> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let decoded = if let Some(rest) = line.strip_prefix("file://") {
        let local = rest.strip_prefix("localhost").unwrap_or(rest);
        let decoded = percent_decode(local);
        if decoded.len() >= 3
            && decoded.as_bytes()[0] == b'/'
            && decoded.as_bytes()[1].is_ascii_alphabetic()
            && decoded.as_bytes()[2] == b':'
        {
            decoded[1..].to_string()
        } else if !decoded.starts_with('/') && decoded.contains('/') {
            format!(r"\\{}", decoded.replace('/', r"\"))
        } else {
            decoded
        }
    } else {
        line.to_string()
    };
    let trimmed = decoded.trim_start_matches("/ cyclical"); // no-op guard for odd xclip output
    let is_drive = trimmed.len() >= 2
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':';
    if trimmed.starts_with('/') || trimmed.starts_with(r"\\") || is_drive {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3])
                .ok()
                .and_then(|value| u8::from_str_radix(value, 16).ok());
            if let Some(byte) = hex {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mime_for_extension(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        // 笔记那条路（`features/notes/noteImages.ts`）一直收 SVG，拖拽这条却漏了：
        // 同一个文件从笔记能进、从对话进不来，用户看到的是「这不是图片」。
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// Read a dragged file as a base64 image attachment. Returns an error for
/// non-image paths so the caller can attach them by path instead.
#[tauri::command(async)]
pub fn read_file_attachment(path: String) -> Result<Value, String> {
    let name = std::path::Path::new(&path)
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());
    let extension = name.rsplit('.').next().unwrap_or("").to_lowercase();
    let Some(mime) = mime_for_extension(&extension) else {
        return Err(format!("not an image: {path}"));
    };
    let bytes = std::fs::read(&path).map_err(|e| format!("{}: {e}", path))?;
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(json!({ "name": name, "data": data, "mimeType": mime }))
}

/// Write an image payload (base64, or a full `data:` URL) to a user-chosen
/// path, so a generated image can be saved outside the media cache. Missing
/// parent directories are created; the returned path is what was written.
#[tauri::command(async)]
pub fn save_media_file(data: String, destination: String) -> Result<String, String> {
    let path = std::path::PathBuf::from(destination.trim());
    if path.file_name().is_none() {
        return Err(format!("无效的保存路径：{destination}"));
    }
    // Tolerate `data:image/jpeg;base64,...` as well as a bare base64 payload.
    let payload = data.rsplit(',').next().unwrap_or(&data);
    let compact: String = payload.chars().filter(|value| !value.is_whitespace()).collect();
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|e| format!("图片数据无法解码：{e}"))?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录 {} 失败：{e}", parent.display()))?;
        }
    }
    std::fs::write(&path, bytes).map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Write a screenshot that only exists as bytes to a temp file Finder can take.
#[tauri::command]
pub fn stage_drag_file(name: String, data: String) -> Result<String, String> {
    let safe = sanitize_staged_filename(&name);
    let dir = std::env::temp_dir().join("orbit-drag");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(safe);
    save_media_file(data, path.to_string_lossy().into_owned())
}

fn is_windows_reserved_device_name(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn sanitize_staged_filename(name: &str) -> String {
    let without_drive = if name.len() >= 2
        && name.as_bytes()[0].is_ascii_alphabetic()
        && name.as_bytes()[1] == b':'
    {
        &name[2..]
    } else {
        name
    };
    let raw = without_drive
        .split(['/', '\\'])
        .rfind(|part| !part.is_empty() && *part != "." && *part != "..")
        .unwrap_or("file");
    let sanitized: String = raw
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if ('\0'..='\x1f').contains(&c) => '_',
            c => c,
        })
        .collect();
    let trimmed = sanitized.trim_end_matches([' ', '.']);
    let base = if trimmed.is_empty() { "file" } else { trimmed };
    let stem = base.split('.').next().unwrap_or(base).trim_end_matches(' ');
    if is_windows_reserved_device_name(stem) {
        format!("_{base}")
    } else {
        base.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_clipboard_path_line, sanitize_staged_filename};

    #[test]
    fn clipboard_line_parser_handles_file_uris_unc_and_literal_percent() {
        assert_eq!(
            parse_clipboard_path_line("file:///D:/My%20Docs/%E4%B8%AD%E6%96%87.png"),
            Some("D:/My Docs/中文.png".to_string())
        );
        assert_eq!(
            parse_clipboard_path_line(r"D:\work\100%20raw.png"),
            Some(r"D:\work\100%20raw.png".to_string())
        );
        assert_eq!(
            parse_clipboard_path_line(r"\\wsl.localhost\Ubuntu\home\user\截图.png"),
            Some(r"\\wsl.localhost\Ubuntu\home\user\截图.png".to_string())
        );
        assert_eq!(
            parse_clipboard_path_line("file:///Users/alice/My%20Shot.png"),
            Some("/Users/alice/My Shot.png".to_string())
        );
        assert_eq!(parse_clipboard_path_line("not a path"), None);
    }

    #[test]
    fn staged_filename_preserves_colons_as_underscores_and_guards_ntfs_names() {
        assert_eq!(
            sanitize_staged_filename("Screenshot 14:28:05.png"),
            "Screenshot 14_28_05.png"
        );
        assert_eq!(
            sanitize_staged_filename(r"C:\Users\Alice\Screenshot 14:28:05.png"),
            "Screenshot 14_28_05.png"
        );
        // 8 个非法字符（含控制字符 \x07）各换成一个下划线。
        assert_eq!(
            sanitize_staged_filename("bad<>:\"|?*\x07name.png . "),
            "bad________name.png"
        );
        assert_eq!(sanitize_staged_filename("con.png"), "_con.png");
        assert_eq!(sanitize_staged_filename("NUL.tar.gz"), "_NUL.tar.gz");
        assert_eq!(sanitize_staged_filename("lpt9"), "_lpt9");
        assert_eq!(sanitize_staged_filename("C:"), "file");
        assert_eq!(sanitize_staged_filename("../.."), "file");
    }
}
