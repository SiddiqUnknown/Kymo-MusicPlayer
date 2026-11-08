use std::env;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::process::Command;

#[derive(Clone, Debug)]
pub struct YtDlpCommand {
    pub program: String,
    pub prefix_args: Vec<String>,
}

/// Resolves the yt-dlp binary or python module
pub fn resolve_ytdlp() -> Option<YtDlpCommand> {
    if let Ok(override_path) = env::var("SIDDTIFY_YT_DLP") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return Some(YtDlpCommand {
                program: trimmed.to_string(),
                prefix_args: Vec::new(),
            });
        }
    }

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

/// Runs yt-dlp with the given arguments asynchronously and returns stdout/stderr
pub async fn run_ytdlp(args: &[&str]) -> Result<String, String> {
    let resolved = resolve_ytdlp().ok_or_else(|| "yt-dlp is not installed".to_string())?;

    let mut cmd = Command::new(&resolved.program);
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
