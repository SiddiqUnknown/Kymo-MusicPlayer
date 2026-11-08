use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const LRCLIB_BASE: &str = "https://lrclib.net/api";
const USER_AGENT: &str = "SiddTify/1.0 (local desktop music player)";

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct LrcResponse {
    pub id: Option<u64>,
    #[serde(rename = "trackName")]
    pub track_name: Option<String>,
    #[serde(rename = "artistName")]
    pub artist_name: Option<String>,
    pub duration: Option<f64>,
    pub instrumental: Option<bool>,
    #[serde(rename = "plainLyrics")]
    pub plain_lyrics: Option<String>,
    #[serde(rename = "syncedLyrics")]
    pub synced_lyrics: Option<String>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct LyricsResult {
    pub status: String,
    pub reason: Option<String>,
    pub synced: Option<String>,
    pub plain: Option<String>,
    pub source: Option<String>,
}

pub async fn fetch_lyrics_lrclib(
    title: &str,
    artist: Option<&str>,
    duration: Option<f64>,
) -> LyricsResult {
    let client = match Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(USER_AGENT)
        .build()
    {
        Ok(c) => c,
        Err(_) => {
            return LyricsResult {
                status: "error".to_string(),
                reason: Some("client-init-failed".to_string()),
                synced: None,
                plain: None,
                source: None,
            };
        }
    };

    let artist_str = artist.unwrap_or("").trim();
    let title_str = title.trim();

    // 1. Try exact match /get
    let mut get_url = format!(
        "{}/get?track_name={}&artist_name={}",
        LRCLIB_BASE,
        urlencoding::encode(title_str),
        urlencoding::encode(artist_str)
    );
    if let Some(dur) = duration {
        if dur > 0.0 {
            get_url.push_str(&format!("&duration={}", dur.round() as u64));
        }
    }

    if let Ok(res) = client.get(&get_url).send().await {
        if res.status().is_success() {
            if let Ok(data) = res.json::<LrcResponse>().await {
                if data.instrumental == Some(true) {
                    return LyricsResult {
                        status: "instrumental".to_string(),
                        reason: None,
                        synced: None,
                        plain: None,
                        source: Some("lrclib".to_string()),
                    };
                }
                if let Some(synced) = data.synced_lyrics {
                    if !synced.trim().is_empty() {
                        return LyricsResult {
                            status: "synced".to_string(),
                            reason: None,
                            synced: Some(synced),
                            plain: data.plain_lyrics,
                            source: Some("lrclib".to_string()),
                        };
                    }
                }
                if let Some(plain) = data.plain_lyrics {
                    if !plain.trim().is_empty() {
                        return LyricsResult {
                            status: "plain".to_string(),
                            reason: None,
                            synced: None,
                            plain: Some(plain),
                            source: Some("lrclib".to_string()),
                        };
                    }
                }
            }
        }
    }

    // 2. Try search fallback /search?q=...
    let query = format!("{} {}", title_str, artist_str);
    let search_url = format!("{}/search?q={}", LRCLIB_BASE, urlencoding::encode(query.trim()));

    if let Ok(res) = client.get(&search_url).send().await {
        if res.status().is_success() {
            if let Ok(list) = res.json::<Vec<LrcResponse>>().await {
                for item in list {
                    if item.instrumental == Some(true) {
                        return LyricsResult {
                            status: "instrumental".to_string(),
                            reason: None,
                            synced: None,
                            plain: None,
                            source: Some("lrclib-search".to_string()),
                        };
                    }
                    if let Some(synced) = item.synced_lyrics {
                        if !synced.trim().is_empty() {
                            return LyricsResult {
                                status: "synced".to_string(),
                                reason: None,
                                synced: Some(synced),
                                plain: item.plain_lyrics,
                                source: Some("lrclib-search".to_string()),
                            };
                        }
                    }
                    if let Some(plain) = item.plain_lyrics {
                        if !plain.trim().is_empty() {
                            return LyricsResult {
                                status: "plain".to_string(),
                                reason: None,
                                synced: None,
                                plain: Some(plain),
                                source: Some("lrclib-search".to_string()),
                            };
                        }
                    }
                }
            }
        }
    }

    LyricsResult {
        status: "not-found".to_string(),
        reason: Some("not-found".to_string()),
        synced: None,
        plain: None,
        source: None,
    }
}
