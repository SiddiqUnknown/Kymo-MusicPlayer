#[cfg(not(target_os = "android"))]
use std::env;
#[cfg(not(target_os = "android"))]
use std::path::Path;
#[cfg(target_os = "windows")]
use std::path::PathBuf;
#[cfg(not(target_os = "android"))]
use std::process::Stdio;
#[cfg(not(target_os = "android"))]
use std::sync::OnceLock;
use std::time::Duration;
#[cfg(not(target_os = "android"))]
use tokio::io::{AsyncBufReadExt, BufReader};
#[cfg(not(target_os = "android"))]
use tokio::process::Command;
#[cfg(not(target_os = "android"))]
use tokio::sync::mpsc;
use tokio::sync::watch;

#[derive(Clone, Debug)]
pub struct YtDlpCommand {
    pub program: String,
    pub prefix_args: Vec<String>,
}

#[cfg(not(target_os = "android"))]
static CACHED_YTDLP: OnceLock<Option<YtDlpCommand>> = OnceLock::new();

#[cfg(not(target_os = "android"))]
fn find_binary_in_dir(dir: &Path, binaries: &[&str]) -> Option<YtDlpCommand> {
    for bin in binaries {
        let full = dir.join(bin);
        if full.is_file() {
            return Some(YtDlpCommand {
                program: full.to_string_lossy().to_string(),
                prefix_args: Vec::new(),
            });
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn collect_python_scripts_dirs(base: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if name.starts_with("python") {
            out.push(path.join("Scripts"));
        }
    }
}

#[cfg(target_os = "windows")]
fn windows_extra_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    if let Ok(exe_path) = env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            dirs.push(parent.to_path_buf());
        }
    }

    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        let local = PathBuf::from(&local_app_data);
        dirs.push(local.join("Microsoft").join("WinGet").join("Links"));

        let winget_packages = local.join("Microsoft").join("WinGet").join("Packages");
        if let Ok(entries) = std::fs::read_dir(&winget_packages) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() && entry.file_name().to_string_lossy().to_lowercase().contains("yt-dlp") {
                    dirs.push(path);
                }
            }
        }

        collect_python_scripts_dirs(&local.join("Programs").join("Python"), &mut dirs);
        dirs.push(local.join("yt-dlp"));
    }

    if let Ok(app_data) = env::var("APPDATA") {
        let roaming = PathBuf::from(&app_data);
        collect_python_scripts_dirs(&roaming.join("Python"), &mut dirs);
    }

    if let Ok(user_profile) = env::var("USERPROFILE") {
        dirs.push(PathBuf::from(user_profile).join("scoop").join("shims"));
    }

    dirs
}

#[cfg(not(target_os = "android"))]
fn resolve_from_path() -> Option<YtDlpCommand> {
    // Check common binary names in PATH
    let binaries = ["yt-dlp.exe", "yt-dlp", "youtube-dl.exe", "youtube-dl"];
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            if let Some(cmd) = find_binary_in_dir(&dir, &binaries) {
                return Some(cmd);
            }
        }
    }

    // On Windows, also scan common user-local install directories before python fallback
    #[cfg(target_os = "windows")]
    {
        for dir in windows_extra_search_dirs() {
            if let Some(cmd) = find_binary_in_dir(&dir, &binaries) {
                return Some(cmd);
            }
        }
    }

    // Check python -m yt_dlp only after checking all binary locations
    let python_candidates = ["python.exe", "python", "py.exe", "py"];
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            for py in &python_candidates {
                let full = dir.join(py);
                if full.is_file() {
                    return Some(YtDlpCommand {
                        program: full.to_string_lossy().to_string(),
                        prefix_args: vec!["-m".to_string(), "yt_dlp".to_string()],
                    });
                }
            }
        }
    }

    None
}

/// Resolves the yt-dlp binary or python module
pub fn resolve_ytdlp() -> Option<YtDlpCommand> {
    #[cfg(target_os = "android")]
    {
        None
    }

    #[cfg(not(target_os = "android"))]
    {
        if let Ok(override_path) = env::var("SIDDTIFY_YT_DLP") {
            let trimmed = override_path.trim();
            if !trimmed.is_empty() {
                return Some(YtDlpCommand {
                    program: trimmed.to_string(),
                    prefix_args: Vec::new(),
                });
            }
        }

        CACHED_YTDLP.get_or_init(resolve_from_path).clone()
    }
}

/// Runs yt-dlp with the given arguments asynchronously and returns stdout/stderr
#[allow(unused_variables)]
pub async fn run_ytdlp(args: &[&str]) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        Err("yt-dlp is not available on Android".to_string())
    }

    #[cfg(not(target_os = "android"))]
    {
        let resolved = resolve_ytdlp().ok_or_else(|| "yt-dlp is not installed".to_string())?;

        let mut cmd = Command::new(&resolved.program);
        cmd.kill_on_drop(true);
        for prefix in &resolved.prefix_args {
            cmd.arg(prefix);
        }
        for arg in args {
            cmd.arg(arg);
        }

        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            // CREATE_NO_WINDOW = 0x08000000 to prevent terminal flicker
            cmd.creation_flags(0x08000000);
        }

        let output = cmd.output().await.map_err(|e| format!("Failed to spawn yt-dlp: {}", e))?;

        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).to_string())
        } else {
            let err_msg = String::from_utf8_lossy(&output.stderr).to_string();
            Err(err_msg)
        }
    }
}

/// Extracts a download percentage from a `yt-dlp --newline --progress` output line,
/// such as `[download]  42.3% of   98.42MiB at    3.12MiB/s ETA 00:18`.
pub fn parse_ytdlp_progress_percent(line: &str) -> Option<f64> {
    let trimmed = line.trim_start_matches(|c: char| c.is_whitespace() || c == '\r');
    let rest = trimmed.strip_prefix("[download]")?.trim_start();
    let token = rest.split_whitespace().next()?;
    let num_str = token.strip_suffix('%')?;
    let pct = num_str.parse::<f64>().ok()?;
    if pct.is_finite() && (0.0..=100.0).contains(&pct) {
        Some(pct)
    } else {
        None
    }
}

/// Runs yt-dlp asynchronously, streaming stdout/stderr line-by-line and invoking `on_percent`
/// for parsed `[download] XX.X%` progress updates.
#[allow(unused_variables, unused_mut)]
pub async fn run_ytdlp_with_progress<F>(args: &[&str], mut on_percent: F) -> Result<String, String>
where
    F: FnMut(f64),
{
    #[cfg(target_os = "android")]
    {
        Err("yt-dlp is not available on Android".to_string())
    }

    #[cfg(not(target_os = "android"))]
    {
        let resolved = resolve_ytdlp().ok_or_else(|| "yt-dlp is not installed".to_string())?;

        let mut cmd = Command::new(&resolved.program);
        cmd.kill_on_drop(true);
        cmd.env("PYTHONIOENCODING", "utf-8");
        for prefix in &resolved.prefix_args {
            cmd.arg(prefix);
        }
        for arg in args {
            cmd.arg(arg);
        }

        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            // CREATE_NO_WINDOW = 0x08000000 to prevent terminal flicker
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn yt-dlp: {}", e))?;

        let (tx, mut rx) = mpsc::channel::<(bool, String)>(64);

        if let Some(stdout) = child.stdout.take() {
            let tx_out = tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf)
                                .trim_end_matches(&['\r', '\n'][..])
                                .to_string();
                            if tx_out.send((false, line)).await.is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        if let Some(stderr) = child.stderr.take() {
            let tx_err = tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf)
                                .trim_end_matches(&['\r', '\n'][..])
                                .to_string();
                            if tx_err.send((true, line)).await.is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        drop(tx);

        let mut stdout_buf = String::new();
        let mut stderr_buf = String::new();
        while let Some((is_stderr, line)) = rx.recv().await {
            if let Some(pct) = parse_ytdlp_progress_percent(&line) {
                on_percent(pct);
            }
            if is_stderr {
                stderr_buf.push_str(&line);
                stderr_buf.push('\n');
            } else {
                stdout_buf.push_str(&line);
                stdout_buf.push('\n');
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|e| format!("Failed waiting for yt-dlp: {}", e))?;

        if status.success() {
            Ok(stdout_buf)
        } else {
            Err(stderr_buf)
        }
    }
}

/// Runs yt-dlp with a hard timeout and generation-based cancellation.
/// Drops (and kills via `kill_on_drop`) the child process if superseded or timed out.
#[allow(unused_variables)]
pub async fn run_ytdlp_cancellable(
    args: &[&str],
    timeout: Duration,
    cancel_rx: &mut watch::Receiver<u64>,
    expected_gen: u64,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        Err("yt-dlp is not available on Android".to_string())
    }

    #[cfg(not(target_os = "android"))]
    {
        if *cancel_rx.borrow() != expected_gen {
            return Err("aborted".to_string());
        }

        let resolved = resolve_ytdlp().ok_or_else(|| "yt-dlp is not installed".to_string())?;

        let mut cmd = Command::new(&resolved.program);
        cmd.kill_on_drop(true);
        for prefix in &resolved.prefix_args {
            cmd.arg(prefix);
        }
        for arg in args {
            cmd.arg(arg);
        }

        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            // CREATE_NO_WINDOW = 0x08000000 to prevent terminal flicker
            cmd.creation_flags(0x08000000);
        }

        let child_fut = cmd.output();
        tokio::pin!(child_fut);

        tokio::select! {
            res = &mut child_fut => {
                let output = res.map_err(|e| format!("Failed to spawn yt-dlp: {}", e))?;
                if output.status.success() {
                    Ok(String::from_utf8_lossy(&output.stdout).to_string())
                } else {
                    let err_msg = String::from_utf8_lossy(&output.stderr).to_string();
                    Err(err_msg)
                }
            }
            _ = tokio::time::sleep(timeout) => {
                Err("timeout".to_string())
            }
            _ = cancel_rx.wait_for(|g| *g != expected_gen) => {
                Err("aborted".to_string())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ytdlp_progress_percent_extracts_valid_percentages() {
        assert_eq!(
            parse_ytdlp_progress_percent("[download]  42.3% of   98.42MiB at    3.12MiB/s ETA 00:18"),
            Some(42.3)
        );
        assert_eq!(
            parse_ytdlp_progress_percent("\r[download] 100% of   12.00MiB in 00:04"),
            Some(100.0)
        );
        assert_eq!(
            parse_ytdlp_progress_percent("[download]   0.0% of ~  50.00MiB at  Unknown B/s"),
            Some(0.0)
        );
        assert_eq!(
            parse_ytdlp_progress_percent("[download] Destination: 50% off.mp3"),
            None
        );
        assert_eq!(
            parse_ytdlp_progress_percent("[ExtractAudio] Destination: track.mp3"),
            None
        );
        assert_eq!(
            parse_ytdlp_progress_percent("[download] 105.0% of 10MiB"),
            None
        );
        assert_eq!(
            parse_ytdlp_progress_percent("[download] -5.0% of 10MiB"),
            None
        );
        assert_eq!(parse_ytdlp_progress_percent(""), None);
    }
}
