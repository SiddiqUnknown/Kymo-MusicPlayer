use crate::services::lyrics::{fetch_lyrics_lrclib, LyricsResult};
use serde_json::Value;

#[tauri::command]
pub async fn lyrics_fetch(track: Value) -> Result<LyricsResult, String> {
    let title = track.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
    if title.is_empty() {
        return Ok(LyricsResult {
            status: "not-found".to_string(),
            reason: Some("missing-title".to_string()),
            synced: None,
            plain: None,
            source: None,
        });
    }

    let artist = track.get("artist").and_then(|v| v.as_str());
    let duration = track.get("duration").and_then(|v| v.as_f64());

    let result = fetch_lyrics_lrclib(title, artist, duration).await;
    Ok(result)
}
