use crate::services::deezer::find_related_artists;
use crate::services::invidious::{search_invidious, SongResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize, Debug)]
pub struct RecommendData {
    pub results: Vec<SongResult>,
    pub seeds: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct RecommendResponse {
    pub success: bool,
    pub reason: Option<String>,
    pub message: Option<String>,
    pub data: Option<RecommendData>,
}

#[tauri::command]
pub async fn recommend_music(payload: Value) -> Result<RecommendResponse, String> {
    let seeds = payload
        .get("seeds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.as_str().map(|str_val| str_val.to_string()))
                .collect::<Vec<String>>()
        })
        .unwrap_or_default();

    if seeds.is_empty() {
        return Ok(RecommendResponse {
            success: false,
            reason: Some("no-seeds".to_string()),
            message: None,
            data: None,
        });
    }

    let mut expanded_seeds = seeds.clone();
    for seed in seeds.iter().take(3) {
        let related = find_related_artists(seed).await;
        for rel in related {
            if !expanded_seeds.contains(&rel) {
                expanded_seeds.push(rel);
            }
        }
    }

    let mut all_results = Vec::new();
    for artist in expanded_seeds.iter().take(4) {
        if let Ok(songs) = search_invidious(artist).await {
            for song in songs.into_iter().take(3) {
                all_results.push(song);
            }
        }
    }

    if all_results.is_empty() {
        return Ok(RecommendResponse {
            success: false,
            reason: Some("no-recommendations".to_string()),
            message: None,
            data: None,
        });
    }

    Ok(RecommendResponse {
        success: true,
        reason: None,
        message: None,
        data: Some(RecommendData {
            results: all_results,
            seeds: expanded_seeds,
        }),
    })
}
