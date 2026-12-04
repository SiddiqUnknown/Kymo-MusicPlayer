use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const LRCLIB_BASE: &str = "https://lrclib.net/api";
const REQUEST_TIMEOUT_SECS: u64 = 12;
const MIN_INTERVAL_MS: u64 = 350;
const RATE_LIMIT_COOLDOWN_SECS: u64 = 60;
const CACHE_TTL_SECS: u64 = 3600;
const MAX_CACHE_ENTRIES: usize = 60;
const DURATION_TOLERANCE_SECONDS: f64 = 8.0;
const MIN_SONG_SECONDS: f64 = 30.0;
const USER_AGENT: &str = "SiddTify/1.0 (local Tauri music player)";

static HTTP_CLIENT: OnceLock<Client> = OnceLock::new();
static REGEXES: OnceLock<LyricsRegexes> = OnceLock::new();
static LYRICS_STATE: OnceLock<Mutex<LyricsServiceState>> = OnceLock::new();

struct LyricsRegexes {
    time_tag: Regex,
    word_time_tag: Regex,
    word_time_markup: Regex,
    speed_variant: Regex,
    slowed_tag: Regex,
    sped_up_tag: Regex,
    nightcore_tag: Regex,
    daycore_tag: Regex,
    bracketed: Regex,
    common_suffixes: Regex,
    trailing_feat_clause: Regex,
    variant_phrases: Regex,
    artist_vevo: Regex,
    artist_channel_noise: Regex,
    title_separator: Regex,
    mashup_separator: Regex,
    whitespace: Regex,
    inst_title: Regex,
}

fn regexes() -> &'static LyricsRegexes {
    REGEXES.get_or_init(|| LyricsRegexes {
        time_tag: Regex::new(r"\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]").expect("valid time_tag regex"),
        word_time_tag: Regex::new(r"<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>").expect("valid word_time_tag regex"),
        word_time_markup: Regex::new(r"<\s*\d{1,3}\s*:\s*\d{1,2}(?:[.:,]\d{1,3})?\s*>").expect("valid word_time_markup regex"),
        speed_variant: Regex::new(r"(?i)slowed|sped[\s-]?up|speed[\s-]?up|nightcore|daycore").expect("valid speed_variant regex"),
        slowed_tag: Regex::new(r"(?i)slowed").expect("valid slowed_tag regex"),
        sped_up_tag: Regex::new(r"(?i)sped[\s-]?up|speed[\s-]?up").expect("valid sped_up_tag regex"),
        nightcore_tag: Regex::new(r"(?i)nightcore").expect("valid nightcore_tag regex"),
        daycore_tag: Regex::new(r"(?i)daycore").expect("valid daycore_tag regex"),
        bracketed: Regex::new(r"\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}").expect("valid bracketed regex"),
        common_suffixes: Regex::new(r"(?i)\b(?:official\s+(?:music\s+)?video|lyric\s+video|audio|visualizer|mv|hd|hq|4k|8k|ft\.?|feat\.?|featuring)\b").expect("valid common_suffixes regex"),
        trailing_feat_clause: Regex::new(r"(?i)\b(?:ft\.?|feat\.?|featuring|prod\.?(?:\s+by)?)\s+[^-|/:~]+$").expect("valid trailing_feat_clause regex"),
        variant_phrases: Regex::new(
            r"(?i)\b(?:(?:super|ultra|extreme|very|mega)\s+slowed|slowed(?:\s+down|\s+to\s+perfection|\s+and\s+reverb|\s*[+&]\s*reverb|\s+reverb|\s+version|\s+edit|\s+remix|\s+mix)?|sped[\s-]*up(?:\s+and\s+reverb|\s*[+&]\s*reverb|\s+reverb|\s+version|\s+edit|\s+remix|\s+mix)?|speed[\s-]*up(?:\s+version|\s+edit|\s+remix|\s+mix)?|nightcore|daycore|pitched(?:\s+down|\s+up)?|(?:with\s+)?reverb(?:ed)?|bass\s+boost(?:ed)?|full\s+bass|jedag\s+jedug|8d(?:\s+audio)?|3d\s+audio|spatial\s+audio|tiktok(?:\s+version|\s+remix|\s+edit|\s+mix|\s+viral|\s+audio|\s+trend|\s+slowed)?|(?:chill|sad|aesthetic|late\s+night|night\s+drive|vibes?|lofi|lo[\s-]fi|phonk|club|extended|original|radio|vip|dj|acoustic|live|studio|clean|explicit)\s+(?:mix|remix|edit|version|playlist)|remix|mix|mashup|bootleg|edit|version|ver|vip|ost|soundtrack|official\s+(?:music\s+)?video|official\s+audio|official\s+lyric(?:s)?(?:\s+video)?|lyric(?:s)?(?:\s+video)?|lirik(?:\s+lagu)?|terjemahan(?:\s+indonesia)?|sub\s+indo(?:nesia)?|eng(?:lish)?\s+sub(?:s)?|audio|visualizer|mv|hd|hq|4k|8k|full\s+album|full\s+song)\b"
        ).expect("valid variant_phrases regex"),
        artist_vevo: Regex::new(r"(?i)\b([a-z0-9]{2,})vevo\b").expect("valid artist_vevo regex"),
        artist_channel_noise: Regex::new(
            r"(?i)(?:\s*-\s*)?\b(?:topic|vevo|official(?:\s+channel|\s+music|\s+artist|\s+youtube)?|music\s+channel|youtube\s+channel)\b"
        ).expect("valid artist_channel_noise regex"),
        title_separator: Regex::new(r"\s+(?:[-–—|:~]|//)\s+").expect("valid title_separator regex"),
        mashup_separator: Regex::new(r"(?i)\s+(?:x|×|vs\.?)\s+").expect("valid mashup_separator regex"),
        whitespace: Regex::new(r"\s+").expect("valid whitespace regex"),
        inst_title: Regex::new(r"(?i)\b(?:instrumental|karaoke)\b|\binst\.").expect("valid inst_title regex"),
    })
}

struct CachedLyricsEntry {
    stored_at: Instant,
    result: LyricsResult,
}

#[derive(Default)]
struct LyricsServiceState {
    cache: HashMap<String, CachedLyricsEntry>,
    order: VecDeque<String>,
    last_request_at: Option<Instant>,
    cooldown_until: Option<Instant>,
}

fn state_mutex() -> &'static Mutex<LyricsServiceState> {
    LYRICS_STATE.get_or_init(|| Mutex::new(LyricsServiceState::default()))
}

fn get_http_client() -> &'static Client {
    HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .user_agent(USER_AGENT)
            .build()
            .expect("Failed to build reqwest client")
    })
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct TrackLyricsInput {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub duration: Option<f64>,
    #[serde(rename = "resolvedDuration")]
    pub resolved_duration: Option<f64>,
    #[serde(rename = "matchedTitle")]
    pub matched_title: Option<String>,
}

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

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct LyricWord {
    pub text: String,
    pub time: f64,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct LyricLine {
    pub time: f64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<LyricWord>>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct LyricsResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<Vec<LyricLine>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plain: Option<String>,
    pub instrumental: bool,
    #[serde(rename = "lrclibDuration")]
    pub lrclib_duration: f64,
    #[serde(rename = "speedVariant")]
    pub speed_variant: bool,
    #[serde(rename = "match", skip_serializing_if = "Option::is_none")]
    pub match_type: Option<String>,
}

impl LyricsResult {
    pub fn simple(status: &str, reason: Option<&str>) -> Self {
        Self {
            status: status.to_string(),
            reason: reason.map(ToString::to_string),
            source: None,
            lines: None,
            plain: None,
            instrumental: status == "instrumental",
            lrclib_duration: 0.0,
            speed_variant: false,
            match_type: None,
        }
    }

    fn with_match(mut self, match_type: &str) -> Self {
        self.match_type = Some(match_type.to_string());
        self
    }
}

fn round_centiseconds(seconds: f64) -> f64 {
    (seconds * 100.0).round() / 100.0
}

fn parse_mm_ss(minutes_str: &str, seconds_str: &str) -> Option<f64> {
    let minutes: f64 = minutes_str.parse().ok()?;
    let seconds: f64 = seconds_str.replace(':', ".").parse().ok()?;
    if minutes.is_finite() && seconds.is_finite() {
        Some(round_centiseconds(minutes * 60.0 + seconds))
    } else {
        None
    }
}

/// Parses word-level `<mm:ss.xx>` LRC markup into timed word chunks.
pub fn parse_word_timings(text: &str) -> Option<Vec<LyricWord>> {
    if !text.contains('<') {
        return None;
    }

    let rx = regexes();
    let mut words = Vec::new();
    let mut cursor = 0usize;
    let mut pending: Option<f64> = None;

    for caps in rx.word_time_tag.captures_iter(text) {
        let full = caps.get(0)?;
        let chunk = text[cursor..full.start()].trim();
        if !chunk.is_empty() {
            if let Some(time) = pending {
                for piece in chunk.split_whitespace() {
                    words.push(LyricWord {
                        text: piece.to_string(),
                        time,
                    });
                }
            }
        }
        pending = parse_mm_ss(&caps[1], &caps[2]);
        cursor = full.end();
    }

    let tail = text[cursor..].trim();
    if !tail.is_empty() {
        if let Some(time) = pending {
            for piece in tail.split_whitespace() {
                words.push(LyricWord {
                    text: piece.to_string(),
                    time,
                });
            }
        }
    }

    if words.is_empty() {
        None
    } else {
        Some(words)
    }
}

/// Parses LRC text into sorted `LyricLine` items matching the frontend contract.
pub fn parse_lrc(synced: &str) -> Vec<LyricLine> {
    let rx = regexes();
    let mut lines = Vec::new();

    for raw in synced.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }

        let caps_list: Vec<_> = rx.time_tag.captures_iter(line).collect();
        if caps_list.is_empty() {
            continue;
        }

        let last_end = caps_list
            .last()
            .and_then(|caps| caps.get(0))
            .map(|m| m.end())
            .unwrap_or(0);
        let body = &line[last_end..];
        let words = parse_word_timings(body);
        let stripped = rx.word_time_markup.replace_all(body, " ");
        let text = rx.whitespace.replace_all(stripped.trim(), " ").into_owned();
        if text.is_empty() {
            continue;
        }

        let times: Vec<f64> = caps_list
            .iter()
            .filter_map(|caps| parse_mm_ss(&caps[1], &caps[2]))
            .collect();
        if times.is_empty() {
            continue;
        }

        let first_time = times[0];
        for time in times {
            let shift = time - first_time;
            let shifted = words.as_ref().map(|items| {
                items
                    .iter()
                    .map(|word| LyricWord {
                        text: word.text.clone(),
                        time: round_centiseconds(word.time + shift),
                    })
                    .collect()
            });
            lines.push(LyricLine {
                time,
                text: text.clone(),
                words: shifted,
            });
        }
    }

    lines.sort_by(|a, b| a.time.total_cmp(&b.time));
    lines
}

fn strip_brackets(title: &str) -> String {
    let rx = regexes();
    let mut cleaned = title.to_string();
    loop {
        let next = rx.bracketed.replace_all(&cleaned, " ").into_owned();
        if next == cleaned {
            break;
        }
        cleaned = next;
    }
    cleaned
}

/// Strips bracketed qualifiers and noisy release suffixes for search & matching.
pub fn sanitize_title_for_search(title: &str) -> String {
    let rx = regexes();
    let cleaned = strip_brackets(title);
    let no_suffix = rx.common_suffixes.replace_all(&cleaned, " ");
    let filtered: String = no_suffix
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || ch.is_whitespace() || matches!(ch, '\'' | '’' | '&' | '-') {
                ch
            } else {
                ' '
            }
        })
        .collect();
    let collapsed = rx.whitespace.replace_all(filtered.trim(), " ").into_owned();
    if collapsed.is_empty() {
        rx.whitespace.replace_all(title.trim(), " ").into_owned()
    } else {
        collapsed
    }
}

/// Strips both bracketed qualifiers and unbracketed YouTube slowed/reverb/mix/lyric
/// modifiers so canonical LRCLIB entries can be searched and matched.
pub fn strip_variant_tags(title: &str) -> String {
    let rx = regexes();
    let unbracketed = strip_brackets(title);
    let no_feat = rx.trailing_feat_clause.replace_all(&unbracketed, " ");
    let no_variants = rx.variant_phrases.replace_all(&no_feat, " ");
    let filtered: String = no_variants
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || ch.is_whitespace() || matches!(ch, '\'' | '’' | '&' | '-') {
                ch
            } else {
                ' '
            }
        })
        .collect();
    let collapsed = rx.whitespace.replace_all(filtered.trim(), " ").into_owned();
    let trimmed = collapsed
        .trim_matches(|ch: char| ch.is_whitespace() || matches!(ch, '-' | '&' | '\'' | '’'))
        .trim()
        .to_string();
    if trimmed.is_empty() {
        sanitize_title_for_search(title)
    } else {
        trimmed
    }
}

pub fn clean_lyrics_artist(artist: &str) -> String {
    let rx = regexes();
    let unbracketed = strip_brackets(artist);
    let no_vevo = rx.artist_vevo.replace_all(&unbracketed, "$1");
    let no_channel = rx.artist_channel_noise.replace_all(&no_vevo, " ");
    let cleaned = sanitize_title_for_search(&no_channel);
    if cleaned.is_empty() {
        let fallback = sanitize_title_for_search(artist);
        if fallback.is_empty() {
            artist.trim().to_string()
        } else {
            fallback
        }
    } else {
        cleaned
    }
}

/// Splits a YouTube-style `"Artist - Song Title (Slowed + Reverb)"` string into
/// `(artist, title)` after stripping variant tags from each segment.
pub fn split_artist_title(raw_title: &str) -> Option<(String, String)> {
    let rx = regexes();
    let unbracketed = strip_brackets(raw_title);
    if !rx.title_separator.is_match(&unbracketed) {
        return None;
    }
    let parts: Vec<String> = rx
        .title_separator
        .split(&unbracketed)
        .map(strip_variant_tags)
        .filter(|seg| !seg.is_empty())
        .collect();
    if parts.len() < 2 {
        return None;
    }
    let artist = parts[0].clone();
    let title = parts[1..].join(" ");
    Some((artist, title))
}

fn split_mashup_titles(title: &str) -> Vec<String> {
    let rx = regexes();
    let clean = strip_variant_tags(title);
    if !rx.mashup_separator.is_match(&clean) {
        return Vec::new();
    }
    rx.mashup_separator
        .split(&clean)
        .map(strip_variant_tags)
        .filter(|part| part.chars().count() >= 2)
        .collect()
}

fn squeeze_name(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect()
}

fn version_title_key(value: &str) -> String {
    let lower = value.to_lowercase();
    let replaced: String = lower
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { ' ' })
        .collect();
    regexes()
        .whitespace
        .replace_all(replaced.trim(), " ")
        .into_owned()
}

fn artist_matches(entry_artist: Option<&str>, wanted_artist: &str) -> bool {
    let left = squeeze_name(entry_artist.unwrap_or(""));
    let right = squeeze_name(wanted_artist);
    if left.is_empty() && right.is_empty() {
        return true;
    }
    if left.is_empty() || right.is_empty() {
        return false;
    }
    left == right || left.contains(&right) || right.contains(&left)
}

fn plain_title_score(candidate_title: &str, wanted_title: &str) -> i32 {
    let left = sanitize_title_for_search(candidate_title).to_lowercase();
    let right = sanitize_title_for_search(wanted_title).to_lowercase();
    let left_core = strip_variant_tags(candidate_title).to_lowercase();
    let right_core = strip_variant_tags(wanted_title).to_lowercase();
    if left.is_empty() || right.is_empty() {
        return 0;
    }
    if left == right || left == right_core || (!left_core.is_empty() && left_core == right_core) {
        2
    } else if left.contains(&right)
        || right.contains(&left)
        || (!left_core.is_empty()
            && !right_core.is_empty()
            && (left_core.contains(&right_core) || right_core.contains(&left_core)))
    {
        1
    } else {
        0
    }
}

fn strip_artist_prefix<'a>(title: &'a str, artist: &str) -> &'a str {
    if artist.is_empty() {
        return title;
    }
    let prefix = format!("{} - ", artist);
    let prefix_len = prefix.len();
    if title.len() >= prefix_len
        && title
            .get(..prefix_len)
            .map(|head| head.eq_ignore_ascii_case(&prefix))
            .unwrap_or(false)
    {
        title[prefix_len..].trim()
    } else {
        title
    }
}

fn title_match_score(entry: &LrcResponse, wanted_title: &str) -> i32 {
    let title = entry.track_name.as_deref().unwrap_or("");
    let artist = entry.artist_name.as_deref().unwrap_or("");
    let bare = strip_artist_prefix(title, artist);
    if bare.len() != title.len() && plain_title_score(bare, wanted_title) == 2 {
        return 2;
    }
    if !artist.is_empty() {
        if let Some((seg_a, seg_b)) = split_artist_title(wanted_title) {
            if artist_matches(Some(artist), &seg_a) && plain_title_score(title, &seg_b) == 2 {
                return 2;
            }
            if artist_matches(Some(artist), &seg_b) && plain_title_score(title, &seg_a) == 2 {
                return 2;
            }
        }
    }
    plain_title_score(title, wanted_title)
}

fn lrc_tag_stats(synced: &str) -> (f64, usize) {
    let rx = regexes();
    let mut span = 0.0f64;
    let mut count = 0usize;
    for caps in rx.time_tag.captures_iter(synced) {
        if let Some(time) = parse_mm_ss(&caps[1], &caps[2]) {
            count += 1;
            if time > span {
                span = time;
            }
        }
    }
    (span, count)
}

fn lrc_span_seconds(synced: &str) -> f64 {
    lrc_tag_stats(synced).0
}

fn is_consistent_entry(entry: &LrcResponse, wanted_duration: f64) -> bool {
    let declared = entry.duration.unwrap_or(0.0);
    if declared <= 0.0 {
        return true;
    }
    if declared < MIN_SONG_SECONDS && !(wanted_duration > 0.0 && wanted_duration < MIN_SONG_SECONDS) {
        return false;
    }
    let (span, count) = entry
        .synced_lyrics
        .as_deref()
        .map(lrc_tag_stats)
        .unwrap_or((0.0, 0));
    if declared < span - 0.5 {
        return false;
    }
    if count >= 5 && declared >= 100.0 && span > 0.0 && span < declared * 0.55 {
        return false;
    }
    true
}

fn has_speed_tag(names: &[Option<&str>]) -> bool {
    let rx = regexes();
    names.iter().flatten().any(|name| rx.speed_variant.is_match(name))
}

fn is_speed_variant(track: &TrackLyricsInput, candidate: &LrcResponse) -> bool {
    let track_is_variant = has_speed_tag(&[
        track.title.as_deref(),
        track.artist.as_deref(),
        track.matched_title.as_deref(),
    ]);
    let candidate_is_variant = has_speed_tag(&[
        candidate.track_name.as_deref(),
        candidate.artist_name.as_deref(),
    ]);
    // Only time-stretch when one side is a speed variant and the other is the
    // canonical recording. When both sides carry the speed tag, the LRC sheet is
    // already timed to the slowed/sped-up vocal tempo.
    track_is_variant != candidate_is_variant
}

fn extract_speed_keyword(names: &[Option<&str>]) -> Option<&'static str> {
    let rx = regexes();
    for text in names.iter().flatten() {
        if rx.slowed_tag.is_match(text) {
            return Some("slowed");
        }
        if rx.sped_up_tag.is_match(text) {
            return Some("sped up");
        }
        if rx.nightcore_tag.is_match(text) {
            return Some("nightcore");
        }
        if rx.daycore_tag.is_match(text) {
            return Some("daycore");
        }
    }
    None
}

struct CandidateCriteria<'a> {
    duration: f64,
    title: &'a str,
    identity_title: &'a str,
    artist: &'a str,
    synced_only: bool,
    tolerance_seconds: f64,
}

fn pick_candidate<'a>(
    results: &'a [LrcResponse],
    wanted: &CandidateCriteria<'_>,
) -> Option<&'a LrcResponse> {
    let mut usable: Vec<&LrcResponse> = results
        .iter()
        .filter(|entry| {
            entry.instrumental != Some(true)
                && (entry
                    .synced_lyrics
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
                    || entry
                        .plain_lyrics
                        .as_deref()
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false))
        })
        .filter(|entry| {
            !wanted.synced_only
                || entry
                    .synced_lyrics
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
        })
        .collect();

    if usable.is_empty() {
        return None;
    }

    let embedded_split =
        split_artist_title(wanted.identity_title).or_else(|| split_artist_title(wanted.title));
    let on_artist = |entry: &LrcResponse| -> bool {
        if artist_matches(entry.artist_name.as_deref(), wanted.artist) {
            return true;
        }
        if let Some((ref emb_artist, ref emb_title)) = embedded_split {
            let entry_title = entry.track_name.as_deref().unwrap_or("");
            if artist_matches(entry.artist_name.as_deref(), emb_artist)
                && plain_title_score(entry_title, emb_title) == 2
            {
                return true;
            }
            if artist_matches(entry.artist_name.as_deref(), emb_title)
                && plain_title_score(entry_title, emb_artist) == 2
            {
                return true;
            }
        }
        false
    };

    let identity_key = version_title_key(wanted.identity_title);
    let mut candidates: Vec<&LrcResponse> = usable
        .iter()
        .copied()
        .filter(|entry| {
            if on_artist(entry) {
                return true;
            }
            let title = entry.track_name.as_deref().unwrap_or("");
            let artist = entry.artist_name.as_deref().unwrap_or("");
            let bare = strip_artist_prefix(title, artist);
            !identity_key.is_empty() && version_title_key(bare) == identity_key
        })
        .collect();

    if candidates.is_empty() && wanted.duration > 0.0 {
        candidates = usable
            .iter()
            .copied()
            .filter(|entry| {
                let dur = entry.duration.unwrap_or(0.0);
                (dur - wanted.duration).abs() <= wanted.tolerance_seconds
            })
            .collect();
    }

    if candidates.is_empty() {
        let base: Vec<&LrcResponse> = if wanted.duration > 0.0 {
            usable
                .iter()
                .copied()
                .filter(|entry| {
                    let dur = entry.duration.unwrap_or(0.0);
                    dur > 0.0 && dur >= wanted.duration * 0.4 && dur <= wanted.duration * 1.5
                })
                .collect()
        } else {
            usable.clone()
        };
        candidates = base
            .into_iter()
            .filter(|entry| title_match_score(entry, wanted.identity_title) == 2)
            .collect();
    }

    if candidates.is_empty() {
        return None;
    }
    usable = candidates;

    let consistent: Vec<&LrcResponse> = usable
        .iter()
        .copied()
        .filter(|entry| is_consistent_entry(entry, wanted.duration))
        .collect();
    if !consistent.is_empty() {
        usable = consistent;
    }

    let wanted_is_speed = has_speed_tag(&[Some(wanted.identity_title), Some(wanted.title)]);
    let entry_is_speed = |entry: &LrcResponse| -> bool {
        has_speed_tag(&[
            entry.track_name.as_deref(),
            entry.artist_name.as_deref(),
        ])
    };

    let near_duration: Vec<&LrcResponse> = if wanted.duration > 0.0 {
        usable
            .iter()
            .copied()
            .filter(|entry| {
                if wanted_is_speed && !entry_is_speed(entry) {
                    return false;
                }
                (entry.duration.unwrap_or(0.0) - wanted.duration).abs() <= wanted.tolerance_seconds
            })
            .collect()
    } else {
        Vec::new()
    };

    let mut pool = if near_duration.is_empty() {
        usable
    } else {
        near_duration
    };

    pool.sort_by(|a, b| {
        let b_synced = b.synced_lyrics.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) as i32;
        let a_synced = a.synced_lyrics.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) as i32;
        let b_artist = on_artist(b) as i32;
        let a_artist = on_artist(a) as i32;
        b_synced
            .cmp(&a_synced)
            .then_with(|| b_artist.cmp(&a_artist))
            .then_with(|| title_match_score(b, wanted.title).cmp(&title_match_score(a, wanted.title)))
            .then_with(|| {
                if wanted.duration <= 0.0 {
                    return std::cmp::Ordering::Equal;
                }
                if wanted_is_speed && !entry_is_speed(a) && !entry_is_speed(b) {
                    let a_span = a.synced_lyrics.as_deref().map(lrc_span_seconds).unwrap_or(0.0);
                    let b_span = b.synced_lyrics.as_deref().map(lrc_span_seconds).unwrap_or(0.0);
                    if a_span > 0.0 && b_span > 0.0 && (a_span - b_span).abs() <= 3.0 {
                        let a_gap = (a.duration.unwrap_or(0.0) - a_span).max(0.0);
                        let b_gap = (b.duration.unwrap_or(0.0) - b_span).max(0.0);
                        if (a_gap - b_gap).abs() > 1.0 {
                            return a_gap.total_cmp(&b_gap);
                        }
                    }
                }
                let a_diff = (a.duration.unwrap_or(0.0) - wanted.duration).abs();
                let b_diff = (b.duration.unwrap_or(0.0) - wanted.duration).abs();
                a_diff.total_cmp(&b_diff)
            })
    });

    pool.into_iter().next()
}

fn to_result(candidate: &LrcResponse, source: &str, track: &TrackLyricsInput) -> LyricsResult {
    if candidate.instrumental == Some(true) {
        return LyricsResult::simple("instrumental", None);
    }

    let lrclib_duration = candidate.duration.unwrap_or(0.0);
    let speed_variant = is_speed_variant(track, candidate);

    if let Some(synced) = candidate.synced_lyrics.as_deref() {
        let lines = parse_lrc(synced);
        if !lines.is_empty() {
            return LyricsResult {
                status: "synced".to_string(),
                reason: None,
                source: Some(source.to_string()),
                lines: Some(lines),
                plain: None,
                instrumental: false,
                lrclib_duration,
                speed_variant,
                match_type: None,
            };
        }
    }

    if let Some(plain) = candidate.plain_lyrics.as_deref().map(str::trim) {
        if !plain.is_empty() {
            return LyricsResult {
                status: "plain".to_string(),
                reason: None,
                source: Some(source.to_string()),
                lines: Some(Vec::new()),
                plain: Some(plain.to_string()),
                instrumental: false,
                lrclib_duration,
                speed_variant,
                match_type: None,
            };
        }
    }

    LyricsResult::simple("not-found", Some("not-found"))
}

enum SearchError {
    RateLimited,
    RequestFailed,
}

async fn wait_rate_slot() -> Result<(), SearchError> {
    let mut guard = state_mutex().lock().await;
    let now = Instant::now();
    if let Some(until) = guard.cooldown_until {
        if now < until {
            return Err(SearchError::RateLimited);
        }
        guard.cooldown_until = None;
    }

    if let Some(last) = guard.last_request_at {
        let elapsed = now.saturating_duration_since(last);
        let min_gap = Duration::from_millis(MIN_INTERVAL_MS);
        if elapsed < min_gap {
            drop(guard);
            tokio::time::sleep(min_gap - elapsed).await;
            guard = state_mutex().lock().await;
        }
    }
    guard.last_request_at = Some(Instant::now());
    Ok(())
}

async fn mark_rate_limited() {
    let mut guard = state_mutex().lock().await;
    guard.cooldown_until = Some(Instant::now() + Duration::from_secs(RATE_LIMIT_COOLDOWN_SECS));
}

async fn search_lrclib(query: &str) -> Result<Vec<LrcResponse>, SearchError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    wait_rate_slot().await?;
    let url = format!("{}/search?q={}", LRCLIB_BASE, urlencoding::encode(trimmed));
    let response = get_http_client()
        .get(&url)
        .send()
        .await
        .map_err(|_| SearchError::RequestFailed)?;

    let status = response.status().as_u16();
    if status == 404 {
        return Ok(Vec::new());
    }
    if status == 429 {
        mark_rate_limited().await;
        return Err(SearchError::RateLimited);
    }
    if !response.status().is_success() {
        return Ok(Vec::new());
    }

    Ok(response.json::<Vec<LrcResponse>>().await.unwrap_or_default())
}

async fn cache_get(key: &str) -> Option<LyricsResult> {
    let mut guard = state_mutex().lock().await;
    if let Some(entry) = guard.cache.get(key) {
        if entry.stored_at.elapsed() < Duration::from_secs(CACHE_TTL_SECS) {
            return Some(entry.result.clone());
        }
        guard.cache.remove(key);
    }
    None
}

async fn cache_put(key: String, result: LyricsResult) {
    let mut guard = state_mutex().lock().await;
    if !guard.cache.contains_key(&key) {
        if guard.cache.len() >= MAX_CACHE_ENTRIES {
            while let Some(oldest) = guard.order.pop_front() {
                if guard.cache.remove(&oldest).is_some() {
                    break;
                }
            }
        }
        guard.order.push_back(key.clone());
    }
    guard.cache.insert(
        key,
        CachedLyricsEntry {
            stored_at: Instant::now(),
            result,
        },
    );
}

pub async fn fetch_lyrics_lrclib(track: TrackLyricsInput) -> LyricsResult {
    let raw_title = track.title.as_deref().unwrap_or("").trim().to_string();
    let artist = track.artist.as_deref().unwrap_or("").trim().to_string();

    if regexes().inst_title.is_match(&raw_title) {
        return LyricsResult::simple("instrumental", Some("title-indicates-instrumental"));
    }

    if raw_title.is_empty() {
        return LyricsResult::simple("not-found", Some("missing-title"));
    }

    let clean_title_value = sanitize_title_for_search(&raw_title);
    if clean_title_value.is_empty() {
        return LyricsResult::simple("not-found", Some("missing-title"));
    }
    let clean_artist_value = clean_lyrics_artist(&artist);

    let duration = track
        .resolved_duration
        .filter(|d| d.is_finite() && *d > 0.0)
        .or_else(|| track.duration.filter(|d| d.is_finite() && *d > 0.0))
        .unwrap_or(0.0);

    let cache_key = format!(
        "{}|{}|{}|{}",
        clean_artist_value,
        clean_title_value,
        raw_title,
        duration.round() as i64
    );

    if let Some(cached) = cache_get(&cache_key).await {
        return cached;
    }

    let result = lookup_cascade(
        &track,
        &raw_title,
        &artist,
        &clean_title_value,
        &clean_artist_value,
        duration,
    )
    .await;

    if result.status != "error" {
        cache_put(cache_key, result.clone()).await;
    }

    result
}

async fn run_dedup_search(
    query: &str,
    queried: &mut HashSet<String>,
    all_results: &mut Vec<LrcResponse>,
) -> Result<Vec<LrcResponse>, SearchError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let key = trimmed.to_lowercase();
    if !queried.insert(key) {
        return Ok(Vec::new());
    }
    let hits = search_lrclib(trimmed).await?;
    all_results.extend(hits.iter().cloned());
    Ok(hits)
}

async fn lookup_cascade(
    track: &TrackLyricsInput,
    raw_title: &str,
    artist: &str,
    clean_title_value: &str,
    clean_artist_value: &str,
    duration: f64,
) -> LyricsResult {
    let mut all_results: Vec<LrcResponse> = Vec::new();
    let mut queried: HashSet<String> = HashSet::new();
    let core_title_value = strip_variant_tags(raw_title);
    let split = split_artist_title(raw_title).or_else(|| {
        track
            .matched_title
            .as_deref()
            .and_then(split_artist_title)
    });

    let effective_artist = if clean_artist_value.is_empty() {
        artist
    } else {
        clean_artist_value
    };

    // Step 1: tagged title (avoid appending third-party YouTube uploader when title embeds "Artist - Title").
    let uploader_differs_from_embedded = split
        .as_ref()
        .map(|(emb_artist, _)| {
            !effective_artist.is_empty() && !artist_matches(Some(emb_artist), effective_artist)
        })
        .unwrap_or(false);
    let tagged_query = if uploader_differs_from_embedded {
        raw_title.to_string()
    } else {
        format!("{} {}", raw_title, effective_artist)
    };
    let tagged = match run_dedup_search(&tagged_query, &mut queried, &mut all_results).await {
        Ok(items) => items,
        Err(SearchError::RateLimited) => return LyricsResult::simple("error", Some("rate-limited")),
        Err(SearchError::RequestFailed) => {
            return LyricsResult::simple("error", Some("request-failed"))
        }
    };
    if let Some(best) = pick_candidate(
        &tagged,
        &CandidateCriteria {
            duration,
            title: raw_title,
            identity_title: raw_title,
            artist: effective_artist,
            synced_only: true,
            tolerance_seconds: DURATION_TOLERANCE_SECONDS,
        },
    ) {
        let matched_tagged_version = raw_title != core_title_value
            && best.track_name.as_deref().unwrap_or("").trim() != core_title_value;
        return to_result(best, "lrclib", track).with_match(if matched_tagged_version {
            "remix"
        } else {
            "standard"
        });
    }

    let identity_key = version_title_key(raw_title);
    if tagged.iter().any(|entry| {
        entry.instrumental == Some(true)
            && version_title_key(entry.track_name.as_deref().unwrap_or("")) == identity_key
    }) {
        return LyricsResult::simple("instrumental", None).with_match("remix");
    }

    // Step 1c: if the track is a slowed/sped-up variant, search "<songTitle> slowed"
    // so pre-timed slowed sheets on LRCLIB are found before canonical fallback.
    if let Some(speed_keyword) =
        extract_speed_keyword(&[Some(raw_title), track.matched_title.as_deref()])
    {
        let target_title = split
            .as_ref()
            .map(|(_, t)| t.as_str())
            .unwrap_or(&core_title_value);
        let variant_query = format!("{} {}", target_title, speed_keyword);
        let variant_hits =
            match run_dedup_search(&variant_query, &mut queried, &mut all_results).await {
                Ok(items) => items,
                Err(SearchError::RateLimited) => {
                    return LyricsResult::simple("error", Some("rate-limited"))
                }
                Err(SearchError::RequestFailed) => {
                    return LyricsResult::simple("error", Some("request-failed"))
                }
            };
        let mut speed_pool: Vec<&LrcResponse> = variant_hits
            .iter()
            .filter(|entry| {
                entry.instrumental != Some(true)
                    && entry
                        .synced_lyrics
                        .as_deref()
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false)
                    && has_speed_tag(&[
                        entry.track_name.as_deref(),
                        entry.artist_name.as_deref(),
                    ])
                    && is_consistent_entry(entry, duration)
                    && plain_title_score(entry.track_name.as_deref().unwrap_or(""), target_title)
                        == 2
                    && (duration <= 0.0
                        || (entry.duration.unwrap_or(0.0) - duration).abs()
                            <= DURATION_TOLERANCE_SECONDS)
            })
            .collect();
        if !speed_pool.is_empty() {
            speed_pool.sort_by(|a, b| {
                let a_diff = (a.duration.unwrap_or(0.0) - duration).abs();
                let b_diff = (b.duration.unwrap_or(0.0) - duration).abs();
                a_diff.total_cmp(&b_diff)
            });
            if let Some(best_speed) = speed_pool.first() {
                return to_result(best_speed, "lrclib-search", track).with_match("remix");
            }
        }
    }

    // Step 2a: embedded "Artist - Title" from YouTube video title, if present.
    if let Some((ref emb_artist, ref emb_title)) = split {
        let split_query = format!("{} {}", emb_artist, emb_title);
        let split_hits = match run_dedup_search(&split_query, &mut queried, &mut all_results).await {
            Ok(items) => items,
            Err(SearchError::RateLimited) => {
                return LyricsResult::simple("error", Some("rate-limited"))
            }
            Err(SearchError::RequestFailed) => {
                return LyricsResult::simple("error", Some("request-failed"))
            }
        };
        if let Some(best) = pick_candidate(
            &split_hits,
            &CandidateCriteria {
                duration,
                title: emb_title,
                identity_title: raw_title,
                artist: emb_artist,
                synced_only: true,
                tolerance_seconds: DURATION_TOLERANCE_SECONDS,
            },
        ) {
            return to_result(best, "lrclib-search", track).with_match("standard");
        }
    }

    // Step 2b: cleaned artist + variant-stripped core title.
    let standard_query = format!("{} {}", clean_artist_value, core_title_value);
    let standard = match run_dedup_search(&standard_query, &mut queried, &mut all_results).await {
        Ok(items) => items,
        Err(SearchError::RateLimited) => return LyricsResult::simple("error", Some("rate-limited")),
        Err(SearchError::RequestFailed) => {
            return LyricsResult::simple("error", Some("request-failed"))
        }
    };
    if let Some(best) = pick_candidate(
        &standard,
        &CandidateCriteria {
            duration,
            title: &core_title_value,
            identity_title: raw_title,
            artist: clean_artist_value,
            synced_only: true,
            tolerance_seconds: DURATION_TOLERANCE_SECONDS,
        },
    ) {
        return to_result(best, "lrclib-search", track).with_match("standard");
    }

    // Step 3a: extracted title only from "Artist - Title" if present.
    if let Some((ref emb_artist, ref emb_title)) = split {
        let extracted_hits = match run_dedup_search(emb_title, &mut queried, &mut all_results).await
        {
            Ok(items) => items,
            Err(SearchError::RateLimited) => {
                return LyricsResult::simple("error", Some("rate-limited"))
            }
            Err(SearchError::RequestFailed) => {
                return LyricsResult::simple("error", Some("request-failed"))
            }
        };
        if let Some(best) = pick_candidate(
            &extracted_hits,
            &CandidateCriteria {
                duration,
                title: emb_title,
                identity_title: raw_title,
                artist: emb_artist,
                synced_only: true,
                tolerance_seconds: DURATION_TOLERANCE_SECONDS,
            },
        ) {
            return to_result(best, "lrclib-search", track).with_match("title-only");
        }
    }

    // Step 3b: variant-stripped core title only.
    let title_only = match run_dedup_search(&core_title_value, &mut queried, &mut all_results).await
    {
        Ok(items) => items,
        Err(SearchError::RateLimited) => return LyricsResult::simple("error", Some("rate-limited")),
        Err(SearchError::RequestFailed) => {
            return LyricsResult::simple("error", Some("request-failed"))
        }
    };
    if let Some(best) = pick_candidate(
        &title_only,
        &CandidateCriteria {
            duration,
            title: &core_title_value,
            identity_title: raw_title,
            artist: clean_artist_value,
            synced_only: true,
            tolerance_seconds: DURATION_TOLERANCE_SECONDS,
        },
    ) {
        return to_result(best, "lrclib-search", track).with_match("title-only");
    }

    if clean_title_value != core_title_value {
        let legacy_hits =
            match run_dedup_search(clean_title_value, &mut queried, &mut all_results).await {
                Ok(items) => items,
                Err(SearchError::RateLimited) => {
                    return LyricsResult::simple("error", Some("rate-limited"))
                }
                Err(SearchError::RequestFailed) => {
                    return LyricsResult::simple("error", Some("request-failed"))
                }
            };
        if let Some(best) = pick_candidate(
            &legacy_hits,
            &CandidateCriteria {
                duration,
                title: &core_title_value,
                identity_title: raw_title,
                artist: clean_artist_value,
                synced_only: true,
                tolerance_seconds: DURATION_TOLERANCE_SECONDS,
            },
        ) {
            return to_result(best, "lrclib-search", track).with_match("title-only");
        }
    }

    // Step 4a: relaxed duration match on collected candidates.
    let relaxed_pool: Vec<LrcResponse> = all_results
        .iter()
        .filter(|entry| {
            entry.instrumental != Some(true)
                && entry
                    .synced_lyrics
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
                && (duration == 0.0
                    || (entry.duration.unwrap_or(0.0) - duration).abs()
                        <= DURATION_TOLERANCE_SECONDS * 2.0)
        })
        .cloned()
        .collect();
    let primary_title = split
        .as_ref()
        .map(|(_, t)| t.as_str())
        .unwrap_or(&core_title_value);
    let primary_artist = split
        .as_ref()
        .map(|(a, _)| a.as_str())
        .unwrap_or(clean_artist_value);
    if let Some(best) = pick_candidate(
        &relaxed_pool,
        &CandidateCriteria {
            duration,
            title: primary_title,
            identity_title: raw_title,
            artist: primary_artist,
            synced_only: true,
            tolerance_seconds: DURATION_TOLERANCE_SECONDS,
        },
    ) {
        return to_result(best, "lrclib-search", track).with_match("relaxed");
    }

    // Step 4b: Mashup / "Song A x Song B" fallback.
    for part_title in split_mashup_titles(primary_title) {
        let part_hits = match run_dedup_search(&part_title, &mut queried, &mut all_results).await {
            Ok(items) => items,
            Err(SearchError::RateLimited) => {
                return LyricsResult::simple("error", Some("rate-limited"))
            }
            Err(SearchError::RequestFailed) => {
                return LyricsResult::simple("error", Some("request-failed"))
            }
        };
        if let Some(best) = pick_candidate(
            &part_hits,
            &CandidateCriteria {
                duration,
                title: &part_title,
                identity_title: &part_title,
                artist: primary_artist,
                synced_only: true,
                tolerance_seconds: DURATION_TOLERANCE_SECONDS,
            },
        ) {
            return to_result(best, "lrclib-search", track).with_match("remix");
        }
    }

    // Step 5: unsynced lyrics fallback.
    if let Some(best) = pick_candidate(
        &all_results,
        &CandidateCriteria {
            duration,
            title: primary_title,
            identity_title: raw_title,
            artist: primary_artist,
            synced_only: false,
            tolerance_seconds: DURATION_TOLERANCE_SECONDS,
        },
    ) {
        return to_result(best, "lrclib-search", track).with_match("standard");
    }

    if all_results.iter().any(|entry| entry.instrumental == Some(true)) {
        return LyricsResult::simple("instrumental", None);
    }

    LyricsResult::simple("not-found", Some("not-found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_and_repeated_lrc_lines() {
        let raw = "[ar:Artist]\n[01:20.50]Second\n[00:12.00][01:40.00]Hook line\n";
        let lines = parse_lrc(raw);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].time, 12.0);
        assert_eq!(lines[0].text, "Hook line");
        assert_eq!(lines[1].time, 80.5);
        assert_eq!(lines[1].text, "Second");
        assert_eq!(lines[2].time, 100.0);
        assert_eq!(lines[2].text, "Hook line");
    }

    #[test]
    fn parses_word_timings_and_shifts_repeated_hooks() {
        let raw = "[00:12.00][01:12.00]<00:12.00>Never <00:12.50>gonna give\n";
        let lines = parse_lrc(raw);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "Never gonna give");
        let first_words = lines[0].words.as_ref().expect("words present");
        assert_eq!(first_words.len(), 3);
        assert_eq!(first_words[0].time, 12.0);
        assert_eq!(first_words[1].time, 12.5);
        assert_eq!(first_words[2].time, 12.5);

        let second_words = lines[1].words.as_ref().expect("shifted words present");
        assert_eq!(second_words[0].time, 72.0);
        assert_eq!(second_words[1].time, 72.5);
    }

    #[test]
    fn cleans_bracketed_qualifiers_and_preserves_unicode() {
        assert_eq!(sanitize_title_for_search("LEGACY (Slowed down)"), "LEGACY");
        assert_eq!(
            sanitize_title_for_search("夜に駆ける [Official Video]"),
            "夜に駆ける"
        );
    }

    #[test]
    fn strips_unbracketed_slowed_reverb_and_mix_tags_and_splits_artist_title() {
        assert_eq!(
            strip_variant_tags("Lil Peep - Nuts (TikTok Version) Slowed"),
            "Lil Peep - Nuts"
        );
        assert_eq!(
            strip_variant_tags("Rumah Ke Rumah - Slowed + Reverb"),
            "Rumah Ke Rumah"
        );
        assert_eq!(
            strip_variant_tags("One More Time - Extended Mix"),
            "One More Time"
        );
        assert_eq!(clean_lyrics_artist("Hindia - Topic"), "Hindia");
        assert_eq!(clean_lyrics_artist("HindiaVEVO"), "Hindia");
        assert_eq!(
            split_artist_title("Lil Peep - Nuts (TikTok Version) Slowed"),
            Some(("Lil Peep".to_string(), "Nuts".to_string()))
        );
    }

    #[test]
    fn picks_candidate_for_youtube_slowed_reverb_and_prefers_tight_canonical_duration() {
        let results = vec![
            LrcResponse {
                id: Some(1),
                track_name: Some("under your spell".to_string()),
                artist_name: Some("snow strippers".to_string()),
                duration: Some(243.312),
                instrumental: Some(false),
                plain_lyrics: None,
                synced_lyrics: Some("[00:00.02]Line 1\n[03:31.53]Last".to_string()),
            },
            LrcResponse {
                id: Some(2),
                track_name: Some("Under Your Spell".to_string()),
                artist_name: Some("Snow Strippers".to_string()),
                duration: Some(218.0),
                instrumental: Some(false),
                plain_lyrics: None,
                synced_lyrics: Some("[00:00.06]Line 1\n[03:31.81]Last".to_string()),
            },
        ];

        let picked = pick_candidate(
            &results,
            &CandidateCriteria {
                duration: 257.0,
                title: "under your spell",
                identity_title: "Snow Strippers - under your spell (slowed + reverb)",
                artist: "Snow Strippers",
                synced_only: true,
                tolerance_seconds: DURATION_TOLERANCE_SECONDS,
            },
        )
        .expect("should pick true 218s canonical duration over inflated 243.3s duration");
        assert_eq!(picked.id, Some(2));
    }

    #[test]
    fn avoids_double_stretching_when_both_track_and_sheet_are_slowed() {
        let track = TrackLyricsInput {
            title: Some("SUICIDAL-IDOL - ecstacy (slowed)".to_string()),
            artist: Some("EUPHXRIA".to_string()),
            duration: Some(120.0),
            resolved_duration: None,
            matched_title: None,
        };
        let slowed_sheet = LrcResponse {
            id: Some(1),
            track_name: Some("ecstacy (slowed)".to_string()),
            artist_name: Some("SUICIDAL-IDOL".to_string()),
            duration: Some(115.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:10.01]Line".to_string()),
        };
        let canonical_sheet = LrcResponse {
            id: Some(2),
            track_name: Some("ecstacy".to_string()),
            artist_name: Some("SUICIDAL-IDOL".to_string()),
            duration: Some(98.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:08.50]Line".to_string()),
        };

        assert!(!is_speed_variant(&track, &slowed_sheet));
        assert!(is_speed_variant(&track, &canonical_sheet));
    }

    #[test]
    fn picks_candidate_by_artist_and_sync_priority() {
        let results = vec![
            LrcResponse {
                id: Some(1),
                track_name: Some("Song".to_string()),
                artist_name: Some("Other Band".to_string()),
                duration: Some(180.0),
                instrumental: Some(false),
                plain_lyrics: None,
                synced_lyrics: Some("[00:10.00]Wrong artist".to_string()),
            },
            LrcResponse {
                id: Some(2),
                track_name: Some("Song".to_string()),
                artist_name: Some("Target Artist".to_string()),
                duration: Some(181.0),
                instrumental: Some(false),
                plain_lyrics: None,
                synced_lyrics: Some("[00:10.00]Right line".to_string()),
            },
        ];

        let picked = pick_candidate(
            &results,
            &CandidateCriteria {
                duration: 180.0,
                title: "Song",
                identity_title: "Song",
                artist: "Target Artist",
                synced_only: true,
                tolerance_seconds: DURATION_TOLERANCE_SECONDS,
            },
        )
        .expect("should pick target artist");
        assert_eq!(picked.id, Some(2));
    }
}
