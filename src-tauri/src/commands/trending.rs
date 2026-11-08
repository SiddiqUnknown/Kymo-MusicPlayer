use crate::services::invidious::{fetch_trending_invidious, SongResult};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug)]
pub struct TrendingData {
    pub results: Vec<SongResult>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TrendingResponse {
    pub success: bool,
    pub reason: Option<String>,
    pub message: Option<String>,
    pub data: Option<TrendingData>,
}

#[tauri::command]
pub async fn trending_music() -> Result<TrendingResponse, String> {
    match fetch_trending_invidious().await {
        Ok(results) => Ok(TrendingResponse {
            success: true,
            reason: None,
            message: None,
            data: Some(TrendingData { results }),
        }),
        Err(err) => Ok(TrendingResponse {
            success: false,
            reason: Some("trending-unavailable".to_string()),
            message: Some(err),
            data: None,
        }),
    }
}
