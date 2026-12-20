//! The app's own trace, with no dependency behind it.
//!
//! One file per day under the app's log directory (`~/Library/Logs/ai.pi.gui`
//! on macOS), the last week kept, every record echoed to stderr so `tauri dev`
//! still shows it in the terminal. Until this existed nothing installed a
//! logger, so every `log::warn!` in the host was a no-op, and a phone call that
//! hung up on 「音频上传跟不上」 left nothing on the desktop to explain it.
//!
//! `ORBIT_LOG=debug|info|warn` picks the level; the default is `info`. Lines
//! from the webview arrive through `log_write`, and the phone forwards its own
//! to the desktop over the pairing socket (`remote_ops`), so both sides of a
//! call end up in one file, on one clock.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn current_log_path() -> Option<PathBuf> {
    let dir = LOG_DIR.get()?;
    let (date, _) = local_stamp(SystemTime::now());
    Some(dir.join(format!("orbit-{date}.log")))
}
use std::time::{SystemTime, UNIX_EPOCH};

use log::{LevelFilter, Log, Metadata, Record};

/// Daily files older than this are removed at startup.
const DAYS_KEPT: usize = 7;
/// The longest line a webview may put in the file.
const MAX_LINE: usize = 2_000;

struct FileLogger {
    dir: PathBuf,
    /// The file for the day named by the string, reopened when the date turns over.
    today: Mutex<Option<(String, File)>>,
}

/// Install the logger into `dir`, creating it if missing. Safe to call once;
/// a second call says so on stderr and leaves the first logger alone.
pub fn install(dir: &Path) {
    let _ = LOG_DIR.set(dir.to_owned());
    if let Err(error) = fs::create_dir_all(dir) {
        eprintln!(
            "[orbit] log directory {} unavailable: {error}; logging to stderr only",
            dir.display()
        );
    } else {
        prune(dir, DAYS_KEPT);
    }
    let level = std::env::var("ORBIT_LOG")
        .ok()
        .and_then(|value| value.parse::<LevelFilter>().ok())
        .unwrap_or(LevelFilter::Info);
    let logger = Box::new(FileLogger { dir: dir.to_owned(), today: Mutex::new(None) });
    // `log` is compiled without its `alloc` feature, so the boxed form is not
    // there; one logger for the life of the process is what leaking says.
    match log::set_logger(Box::leak(logger)) {
        Ok(()) => log::set_max_level(level),
        Err(_) => eprintln!("[orbit] a logger is already installed; file logging skipped"),
    }
    log::info!(
        "orbit {} logging at {} into {}",
        env!("CARGO_PKG_VERSION"),
        level,
        dir.display()
    );
}

/// Daily files sort chronologically by name; drop everything past the newest `keep`.
fn prune(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "log"))
        .collect();
    files.sort();
    let excess = files.len().saturating_sub(keep);
    for stale in &files[..excess] {
        let _ = fs::remove_file(stale);
    }
}

impl Log for FileLogger {
    fn enabled(&self, metadata: &Metadata) -> bool {
        metadata.level() <= log::max_level()
    }

    fn log(&self, record: &Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let (date, stamp) = local_stamp(SystemTime::now());
        let line = format!("{stamp} {:>5} {}: {}\n", record.level(), record.target(), record.args());
        eprint!("{line}");
        let mut today = self.today.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if today.as_ref().is_none_or(|(open, _)| open != &date) {
            match OpenOptions::new().create(true).append(true).open(self.dir.join(format!("orbit-{date}.log"))) {
                Ok(file) => *today = Some((date, file)),
                Err(error) => {
                    eprintln!("[orbit] cannot open today's log file: {error}");
                    return;
                }
            }
        }
        if let Some((_, file)) = today.as_mut() {
            let _ = file.write_all(line.as_bytes());
        }
    }

    fn flush(&self) {
        let mut today = self.today.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, file)) = today.as_mut() {
            let _ = file.flush();
        }
    }
}

/// `(YYYY-MM-DD, YYYY-MM-DDTHH:MM:SS.mmm+HH:MM)` on the machine's clock.
///
/// `localtime_r` gives the broken-down time and its offset in one call; without
/// it (Windows, or a zone the C library refuses to name) the stamp is UTC.
fn local_stamp(now: SystemTime) -> (String, String) {
    let millis = i64::try_from(now.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()).unwrap_or(i64::MAX);
    let seconds = millis.div_euclid(1_000);
    let ms = millis.rem_euclid(1_000);
    #[cfg(unix)]
    let local = unsafe {
        // A `tm` is plain old data; zeroed is a valid value for `localtime_r` to fill.
        let mut broken: libc::tm = std::mem::zeroed();
        let time_t: libc::time_t = seconds;
        if libc::localtime_r(&time_t, &mut broken).is_null() {
            None
        } else {
            Some((
                i64::from(broken.tm_year) + 1900,
                u32::try_from(broken.tm_mon).unwrap_or(0) + 1,
                u32::try_from(broken.tm_mday).unwrap_or(0),
                u32::try_from(broken.tm_hour).unwrap_or(0),
                u32::try_from(broken.tm_min).unwrap_or(0),
                u32::try_from(broken.tm_sec).unwrap_or(0),
                broken.tm_gmtoff,
            ))
        }
    };
    #[cfg(windows)]
    let local = crate::windows::local_time_from_unix_seconds(seconds);
    #[cfg(not(any(unix, windows)))]
    let local: Option<(i64, u32, u32, u32, u32, u32, i64)> = None;
    let (year, month, day, hour, minute, second, offset) = local.unwrap_or_else(|| {
        let days = seconds.div_euclid(86_400);
        let (year, month, day) = crate::sessions::civil_from_days(days);
        let within = seconds.rem_euclid(86_400);
        (year, month, day, (within / 3_600) as u32, ((within % 3_600) / 60) as u32, (within % 60) as u32, 0)
    });
    let sign = if offset < 0 { '-' } else { '+' };
    let offset = offset.abs();
    let date = format!("{year:04}-{month:02}-{day:02}");
    let stamp = format!(
        "{date}T{hour:02}:{minute:02}:{second:02}.{ms:03}{sign}{:02}:{:02}",
        offset / 3_600,
        (offset % 3_600) / 60
    );
    (date, stamp)
}

/// One line from a webview, named by its shell. Newlines fold into ` | ` so one
/// call cannot forge several entries.
pub(crate) fn write_from(source: &str, message: &str, level: Option<&str>) {
    let line: String = message
        .split(['\n', '\r'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" | ")
        .chars()
        .take(MAX_LINE)
        .collect();
    match level {
        Some("warn") | Some("error") => log::warn!(target: "orbit::gui", "[{source}] {line}"),
        _ => log::info!(target: "orbit::gui", "[{source}] {line}"),
    }
}

/// Put one line in the desktop's log. The phone sends the same line to the
/// desktop instead, where `remote_ops` answers with the same function.
#[tauri::command]
pub fn log_write(message: String, level: Option<String>) -> Result<(), String> {
    write_from("gui", &message, level.as_deref());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{local_stamp, prune};
    use std::fs::{self, File};
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn a_stamp_carries_the_local_offset_and_round_trips() {
        // 2026-12-02T08:27:28.068Z. Whatever zone the machine is in, the stamp
        // read back with its own offset must be that instant again.
        let (date, stamp) = local_stamp(UNIX_EPOCH + Duration::from_millis(1_796_200_048_068));
        assert_eq!(date.len(), 10, "{date}");
        assert!(stamp.starts_with(&date), "{stamp}");
        assert!(stamp.contains(".068"), "{stamp}");
        assert_eq!(crate::sessions::iso_to_ms(&stamp), Some(1_796_200_048_068), "{stamp}");
    }

    #[test]
    fn pruning_keeps_the_newest_files() {
        let dir = std::env::temp_dir().join(format!("orbit-filelog-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for day in 1..=10 {
            File::create(dir.join(format!("orbit-2026-11-{day:02}.log"))).unwrap();
        }
        File::create(dir.join("notes.txt")).unwrap();
        prune(&dir, 7);
        let mut left: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left.len(), 8, "{left:?}");
        assert!(left.contains(&"orbit-2026-11-04.log".to_string()));
        assert!(!left.contains(&"orbit-2026-11-03.log".to_string()));
        assert!(left.contains(&"notes.txt".to_string()), "only daily logs are pruned");
        let _ = fs::remove_dir_all(&dir);
    }
}
