use crate::services::deezer::{fetch_artist_top_tracks, find_artist_id_and_related};
use crate::services::invidious::{search_all_resilient, SongResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashSet, VecDeque};

const RECOMMENDATION_LIMIT: usize = 12;
const MAX_SEED_ARTISTS: usize = 3;
const MAX_RELATED_ARTISTS: usize = 6;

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

fn normalize_text(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn normalize_track_key(artist: &str, title: &str) -> String {
    format!("{}|{}", normalize_text(artist), normalize_text(title))
}

fn normalize_raw_key(raw: &str) -> String {
    if let Some((artist, title)) = raw.split_once('|') {
        normalize_track_key(artist, title)
    } else {
        normalize_text(raw)
    }
}

fn extract_seeds(payload: &Value) -> Vec<String> {
    let mut seeds = Vec::new();
    let mut seen = HashSet::new();

    let Some(arr) = payload.get("seeds").and_then(|v| v.as_array()) else {
        return seeds;
    };

    for item in arr {
        let raw = item
            .as_str()
            .or_else(|| item.get("name").and_then(|v| v.as_str()));
        let Some(name) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let norm = normalize_text(name);
        if norm.is_empty() || norm == "unknown artist" {
            continue;
        }
        if seen.insert(norm) {
            seeds.push(name.to_string());
        }
    }

    seeds
}

fn extract_exclusions(payload: &Value) -> (HashSet<String>, HashSet<String>) {
    let exclude_ids = payload
        .get("excludeIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(str::to_string)
                .collect::<HashSet<_>>()
        })
        .unwrap_or_default();

    let exclude_keys = payload
        .get("excludeKeys")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(normalize_raw_key))
                .filter(|k| !k.is_empty() && k != "|")
                .collect::<HashSet<_>>()
        })
        .unwrap_or_default();

    (exclude_ids, exclude_keys)
}

fn interleave_and_dedupe(
    buckets: Vec<Vec<SongResult>>,
    exclude_ids: &HashSet<String>,
    exclude_keys: &HashSet<String>,
    limit: usize,
) -> Vec<SongResult> {
    let mut queues: Vec<VecDeque<SongResult>> = buckets
        .into_iter()
        .filter(|b| !b.is_empty())
        .map(VecDeque::from)
        .collect();

    let mut results = Vec::with_capacity(limit);
    let mut seen_ids = HashSet::new();
    let mut seen_keys = HashSet::new();

    while results.len() < limit {
        let mut progressed = false;

        for queue in &mut queues {
            if results.len() >= limit {
                break;
            }
            while let Some(song) = queue.pop_front() {
                let key = normalize_track_key(&song.artist, &song.title);
                if exclude_ids.contains(&song.id)
                    || exclude_keys.contains(&key)
                    || seen_ids.contains(&song.id)
                    || seen_keys.contains(&key)
                {
                    continue;
                }
                seen_ids.insert(song.id.clone());
                seen_keys.insert(key);
                results.push(song);
                progressed = true;
                break;
            }
        }

        if !progressed {
            break;
        }
    }

    results
}

#[tauri::command]
pub async fn recommend_music(payload: Value) -> Result<RecommendResponse, String> {
    let seeds = extract_seeds(&payload);

    if seeds.is_empty() {
        return Ok(RecommendResponse {
            success: false,
            reason: Some("no-seeds".to_string()),
            message: None,
            data: None,
        });
    }

    let (exclude_ids, exclude_keys) = extract_exclusions(&payload);

    let mut expanded_seeds: Vec<String> = Vec::new();
    let mut seen_seed_names: HashSet<String> = HashSet::new();
    let mut seed_artist_ids: Vec<u64> = Vec::new();
    let mut seen_artist_ids: HashSet<u64> = HashSet::new();
    let mut related_per_seed: Vec<Vec<(u64, String)>> = Vec::new();

    let seed_tasks: Vec<(String, _)> = seeds
        .iter()
        .take(MAX_SEED_ARTISTS)
        .map(|seed| {
            let seed_owned = seed.clone();
            let handle = tokio::spawn(async move { find_artist_id_and_related(&seed_owned).await });
            (seed.clone(), handle)
        })
        .collect();

    for (seed, handle) in seed_tasks {
        if let Ok(Some((artist_id, artist_name, related))) = handle.await {
            if seen_artist_ids.insert(artist_id) {
                seed_artist_ids.push(artist_id);
            }
            if seen_seed_names.insert(normalize_text(&artist_name)) {
                expanded_seeds.push(artist_name);
            }
            related_per_seed.push(related);
        } else if seen_seed_names.insert(normalize_text(&seed)) {
            expanded_seeds.push(seed);
        }
    }

    // Interleave related artists across seeds so every top seed contributes discovery.
    let mut related_artist_ids: Vec<u64> = Vec::new();
    let mut related_queues: Vec<VecDeque<(u64, String)>> =
        related_per_seed.into_iter().map(VecDeque::from).collect();
    while related_artist_ids.len() < MAX_RELATED_ARTISTS {
        let mut added = false;
        for queue in &mut related_queues {
            if related_artist_ids.len() >= MAX_RELATED_ARTISTS {
                break;
            }
            while let Some((rel_id, rel_name)) = queue.pop_front() {
                if seen_artist_ids.insert(rel_id) {
                    related_artist_ids.push(rel_id);
                    if seen_seed_names.insert(normalize_text(&rel_name)) {
                        expanded_seeds.push(rel_name);
                    }
                    added = true;
                    break;
                }
            }
        }
        if !added {
            break;
        }
    }

    // Primary Deezer path: fetch related + seed top tracks concurrently in deterministic bucket order.
    let mut track_tasks: Vec<(usize, _)> =
        Vec::with_capacity(related_artist_ids.len() + seed_artist_ids.len());
    for rel_id in related_artist_ids {
        track_tasks.push((5, tokio::spawn(fetch_artist_top_tracks(rel_id, 5))));
    }
    for seed_id in seed_artist_ids {
        track_tasks.push((3, tokio::spawn(fetch_artist_top_tracks(seed_id, 4))));
    }

    let mut deezer_buckets: Vec<Vec<SongResult>> = Vec::with_capacity(track_tasks.len());
    for (cap, handle) in track_tasks {
        if let Ok(tracks) = handle.await {
            let capped: Vec<SongResult> = tracks.into_iter().take(cap).collect();
            if !capped.is_empty() {
                deezer_buckets.push(capped);
            }
        }
    }

    let mut results = interleave_and_dedupe(
        deezer_buckets,
        &exclude_ids,
        &exclude_keys,
        RECOMMENDATION_LIMIT,
    );

    // Fallback only if Deezer returned nothing: resilient search across up to 3 seed artists.
    if results.is_empty() {
        let mut fallback_buckets: Vec<Vec<SongResult>> = Vec::new();
        for seed in seeds.iter().take(MAX_SEED_ARTISTS) {
            if let Ok(songs) = search_all_resilient(seed).await {
                if !songs.is_empty() {
                    fallback_buckets.push(songs);
                }
            }
        }
        results = interleave_and_dedupe(
            fallback_buckets,
            &exclude_ids,
            &exclude_keys,
            RECOMMENDATION_LIMIT,
        );
    }

    if results.is_empty() {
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
            results,
            seeds: expanded_seeds,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn song(id: &str, artist: &str, title: &str) -> SongResult {
        SongResult {
            id: id.to_string(),
            title: title.to_string(),
            artist: artist.to_string(),
            duration: 200,
            cover: "https://example.com/cover.jpg".to_string(),
            source_page_url: String::new(),
            requires_full_audio: true,
        }
    }

    #[test]
    fn extracts_object_and_string_seeds_deduplicated() {
        let payload = json!({
            "seeds": [
                { "name": "Hindia", "plays": 5 },
                { "name": "  hindia  ", "plays": 2 },
                "NIKI",
                { "name": "Unknown Artist", "plays": 9 },
                "  ",
                { "name": "Tame Impala", "plays": 1 }
            ]
        });
        assert_eq!(extract_seeds(&payload), vec!["Hindia", "NIKI", "Tame Impala"]);
    }

    #[test]
    fn extracts_only_string_seeds() {
        let payload = json!({
            "seeds": ["Radiohead", "Daft Punk"]
        });
        assert_eq!(extract_seeds(&payload), vec!["Radiohead", "Daft Punk"]);
    }

    #[test]
    fn filters_exclusions_dedupes_and_interleaves_round_robin() {
        let payload = json!({
            "excludeIds": ["dz:101"],
            "excludeKeys": ["Artist A | Song Two", "  artist b|song one  "]
        });
        let (exclude_ids, exclude_keys) = extract_exclusions(&payload);

        let buckets = vec![
            vec![
                song("dz:101", "Artist A", "Song One"),        // excluded by id
                song("dz:102", "artist a", "song   two"),      // excluded by normalized key
                song("dz:103", "Artist A", "Song Three"),      // kept (round 1, bucket 0)
                song("dz:104", "Artist A", "Song Four"),       // kept (round 2, bucket 0)
            ],
            vec![
                song("dz:201", "Artist B", "Song One"),        // excluded by normalized key
                song("dz:202", "Artist B", "Song Two"),        // kept (round 1, bucket 1)
                song("dz:202", "Artist B", "Song Two"),        // dup id
                song("dz:203", "Artist B", "Song Two"),        // dup key
                song("dz:204", "Artist B", "Song Three"),      // kept (round 2, bucket 1)
            ],
            vec![
                song("dz:301", "Artist C", "Song One"),        // kept (round 1, bucket 2)
            ],
        ];

        let out = interleave_and_dedupe(buckets, &exclude_ids, &exclude_keys, 4);
        let ids: Vec<&str> = out.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["dz:103", "dz:202", "dz:301", "dz:104"]);
    }
}
