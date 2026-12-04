use crate::services::invidious::{search_all_resilient, SongResult};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug)]
pub struct SearchData {
    pub query: String,
    pub results: Vec<SongResult>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct SearchResponse {
    pub success: bool,
    pub reason: Option<String>,
    pub message: Option<String>,
    pub data: Option<SearchData>,
}

#[tauri::command]
pub async fn search_songs(query: String) -> Result<SearchResponse, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(SearchResponse {
            success: false,
            reason: Some("empty-query".to_string()),
            message: None,
            data: None,
        });
    }

    match search_all_resilient(trimmed).await {
        Ok(results) => Ok(SearchResponse {
            success: true,
            reason: None,
            message: None,
            data: Some(SearchData {
                query: trimmed.to_string(),
                results,
            }),
        }),
        Err(err) => Ok(SearchResponse {
            success: false,
            reason: Some("search-unavailable".to_string()),
            message: Some(err),
            data: None,
        }),
    }
}
