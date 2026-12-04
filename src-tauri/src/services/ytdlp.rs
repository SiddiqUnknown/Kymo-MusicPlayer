#[cfg(not(target_os = "android"))]
use std::env;
#[cfg(not(target_os = "android"))]
use std::process::Stdio;
#[cfg(not(target_os = "android"))]
use std::sync::OnceLock;
use std::time::Duration;
#[cfg(not(target_os = "android"))]
use tokio::process::Command;
use tokio::sync::watch;

#[derive(Clone, Debug)]
pub struct YtDlpCommand {
    pub program: String,
    pub prefix_args: Vec<String>,
}

#[cfg(not(target_os = "android"))]
static CACHED_YTDLP: OnceLock<Option<YtDlpCommand>> = OnceLock::new();

#[cfg(not(target_os = "android"))]
fn resolve_from_path() -> Option<YtDlpCommand> {
    // Check common binary names
    let binaries = ["yt-dlp.exe", "yt-dlp", "youtube-dl.exe", "youtube-dl"];
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            for bin in &binaries {
                let full = dir.join(bin);
                if full.is_file() {
                    return Some(YtDlpCommand {
                        program: full.to_string_lossy().to_string(),
                        prefix_args: Vec::new(),
                    });
                }
            }
        }
    }

    // Check python -m yt_dlp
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
