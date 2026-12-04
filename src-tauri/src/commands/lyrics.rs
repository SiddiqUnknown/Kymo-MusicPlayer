use serde_json::Value;

use crate::services::lyrics::{fetch_lyrics_lrclib, LyricsResult, TrackLyricsInput};

#[tauri::command]
pub async fn lyrics_fetch(track: Value) -> Result<LyricsResult, String> {
    let input = serde_json::from_value::<TrackLyricsInput>(track).unwrap_or_default();
    if input.title.as_deref().unwrap_or("").trim().is_empty() {
        return Ok(LyricsResult::simple("not-found", Some("missing-title")));
    }

    Ok(fetch_lyrics_lrclib(input).await)
}
