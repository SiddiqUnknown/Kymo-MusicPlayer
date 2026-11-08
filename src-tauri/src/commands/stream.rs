use crate::services::invidious::INVIDIOUS_INSTANCES;
use crate::services::ytdlp::run_ytdlp;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Serialize, Deserialize, Debug)]
pub struct StreamData {
    #[serde(rename = "audioUrl")]
    pub audio_url: String,
    pub provider: String,
    #[serde(rename = "matchedTitle")]
    pub matched_title: Option<String>,
    #[serde(rename = "resolvedDuration")]
    pub resolved_duration: Option<f64>,
    #[serde(rename = "metadataDuration")]
    pub metadata_duration: Option<f64>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct StreamResponse {
    pub success: bool,
    pub reason: Option<String>,
    pub data: Option<StreamData>,
}

#[tauri::command]
pub async fn stream_resolve_full_audio(track: Value) -> Result<StreamResponse, String> {
    let source_url = track
        .get("sourcePageUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let title = track
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let artist = track
        .get("artist")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let metadata_duration = track.get("duration").and_then(|v| v.as_f64());

    // 1. Try yt-dlp first
    let query_target = if let Some(url) = &source_url {
        url.clone()
    } else {
        format!("ytsearch1:{} {}", title, artist)
    };

    let ytdlp_args = [
        "-f",
        "bestaudio/best",
        "-g",
        "--no-playlist",
        "--default-search",
        "ytsearch",
        &query_target,
    ];

    if let Ok(output) = run_ytdlp(&ytdlp_args).await {
        let first_line = output.lines().find(|l| l.starts_with("http")).map(|s| s.trim());
        if let Some(stream_url) = first_line {
            return Ok(StreamResponse {
                success: true,
                reason: None,
                data: Some(StreamData {
                    audio_url: stream_url.to_string(),
                    provider: "yt-dlp".to_string(),
                    matched_title: Some(format!("{} - {}", artist, title)),
                    resolved_duration: metadata_duration,
                    metadata_duration,
                }),
            });
        }
    }

    // 2. Fallback to Invidious
    if let Some(url) = &source_url {
        if let Some(vid) = extract_youtube_id(url) {
            let client = Client::builder()
                .timeout(Duration::from_secs(8))
                .user_agent("Mozilla/5.0")
                .build()
                .map_err(|e| e.to_string())?;

            for base in INVIDIOUS_INSTANCES {
                let api_url = format!("{}/api/v1/videos/{}", base, vid);
                if let Ok(res) = client.get(&api_url).send().await {
                    if res.status().is_success() {
                        if let Ok(video_data) = res.json::<Value>().await {
                            if let Some(formats) = video_data.get("adaptiveFormats").and_then(|f| f.as_array()) {
                                for fmt in formats {
                                    let mime = fmt.get("type").and_then(|t| t.as_str()).unwrap_or("");
                                    if mime.starts_with("audio/") {
                                        if let Some(u) = fmt.get("url").and_then(|u| u.as_str()) {
                                            return Ok(StreamResponse {
                                                success: true,
                                                reason: None,
                                                data: Some(StreamData {
                                                    audio_url: u.to_string(),
                                                    provider: "invidious".to_string(),
                                                    matched_title: Some(format!("{} - {}", artist, title)),
                                                    resolved_duration: metadata_duration,
                                                    metadata_duration,
                                                }),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(StreamResponse {
        success: false,
        reason: Some("no-provider-match".to_string()),
        data: None,
    })
}

fn extract_youtube_id(url: &str) -> Option<String> {
    if let Ok(parsed) = url::Url::parse(url) {
        if parsed.host_str() == Some("youtu.be") {
            return parsed.path_segments().and_then(|mut s| s.next()).map(|id| id.to_string());
        }
        for (k, v) in parsed.query_pairs() {
            if k == "v" {
                return Some(v.to_string());
            }
        }
    }
    None
}
