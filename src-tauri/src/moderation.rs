// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const EMPTY_USERNAME: &str = "EMPTY_USERNAME";
pub const USERNAME_TOO_SHORT: &str = "USERNAME_TOO_SHORT";
pub const USERNAME_TOO_LONG: &str = "USERNAME_TOO_LONG";
pub const INVALID_USERNAME_CHARACTERS: &str = "INVALID_USERNAME_CHARACTERS";
pub const USERNAME_REQUIRES_ALPHANUMERIC: &str = "USERNAME_REQUIRES_ALPHANUMERIC";
pub const INAPPROPRIATE_USERNAME: &str = "INAPPROPRIATE_USERNAME";
pub const RESERVED_USERNAME: &str = "RESERVED_USERNAME";
pub const DUPLICATE_USERNAME: &str = "DUPLICATE_USERNAME";
pub const PROFILE_LIMIT_REACHED: &str = "PROFILE_LIMIT_REACHED";
pub const VALIDATION_UNAVAILABLE: &str = "VALIDATION_UNAVAILABLE";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DictionaryEntry {
    term: String,
    #[allow(dead_code)]
    language: String,
    #[allow(dead_code)]
    category: String,
    #[allow(dead_code)]
    severity: String,
    #[allow(dead_code)]
    match_policy: String,
    #[allow(dead_code)]
    sources: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct DictionaryFile {
    language: String,
    entries: Vec<DictionaryEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NormalizationRules {
    number_substitutions: HashMap<String, String>,
    remove_underscores_for_segments: bool,
    repeated_character_policy: String,
}

pub struct ModerationEngine {
    exact: HashSet<String>,
    normalized: HashSet<String>,
    segments: HashSet<String>,
    restricted_substrings: Vec<String>,
    exceptions: HashSet<String>,
    reserved: HashSet<String>,
    substitutions: HashMap<char, char>,
    remove_underscores_for_segments: bool,
}

fn normalize_for_moderation(username: &str, substitutions: &HashMap<char, char>) -> String {
    username
        .chars()
        .map(|character| {
            let lower = character.to_ascii_lowercase();
            substitutions.get(&lower).copied().unwrap_or(lower)
        })
        .collect()
}

fn collapse_repeated_characters(username: &str) -> String {
    let mut result = String::new();
    let mut previous: Option<char> = None;
    let mut run = 0usize;
    for character in username.chars() {
        if previous == Some(character) {
            run += 1;
            if run == 1 {
                result.push(character);
            }
        } else {
            previous = Some(character);
            run = 1;
            result.push(character);
        }
    }
    result
}

impl ModerationEngine {
    fn load() -> Result<Self, String> {
        let normalization: NormalizationRules =
            serde_json::from_str(include_str!("../resources/moderation/normalization.json"))
                .map_err(|_| "Moderation normalization rules failed to load.".to_string())?;
        if normalization.repeated_character_policy != "collapse_runs_to_single_character" {
            return Err("Moderation normalization policy is unsupported.".to_string());
        }
        let mut substitutions = HashMap::new();
        for (from, to) in normalization.number_substitutions {
            let mut from_characters = from.chars();
            let mut to_characters = to.chars();
            let (Some(from), Some(to)) = (from_characters.next(), to_characters.next()) else {
                return Err("Moderation normalization substitution is invalid.".to_string());
            };
            if from_characters.next().is_some()
                || to_characters.next().is_some()
                || !from.is_ascii_digit()
                || !to.is_ascii_alphanumeric()
            {
                return Err("Moderation normalization substitution is invalid.".to_string());
            }
            substitutions.insert(from, to);
        }
        let raw = [
            include_str!("../resources/moderation/dictionaries/en.json"),
            include_str!("../resources/moderation/dictionaries/hi.json"),
            include_str!("../resources/moderation/dictionaries/es.json"),
            include_str!("../resources/moderation/dictionaries/pt.json"),
            include_str!("../resources/moderation/dictionaries/ru.json"),
            include_str!("../resources/moderation/dictionaries/de.json"),
            include_str!("../resources/moderation/dictionaries/fr.json"),
            include_str!("../resources/moderation/dictionaries/it.json"),
            include_str!("../resources/moderation/dictionaries/bn.json"),
            include_str!("../resources/moderation/dictionaries/ur.json"),
            include_str!("../resources/moderation/dictionaries/ar.json"),
            include_str!("../resources/moderation/dictionaries/tr.json"),
            include_str!("../resources/moderation/dictionaries/pl.json"),
            include_str!("../resources/moderation/dictionaries/nl.json"),
            include_str!("../resources/moderation/dictionaries/id.json"),
        ];
        let mut exact = HashSet::new();
        let mut normalized = HashSet::new();
        let mut segments = HashSet::new();
        let mut restricted_substrings = Vec::new();
        for text in raw {
            let file: DictionaryFile = serde_json::from_str(text)
                .map_err(|_| "Moderation dictionary failed to load.".to_string())?;
            if ![
                "en", "hi", "es", "pt", "ru", "de", "fr", "it", "bn", "ur", "ar", "tr", "pl", "nl",
                "id",
            ]
            .contains(&file.language.as_str())
            {
                return Err("Moderation dictionary contains an unsupported language.".to_string());
            }
            for entry in file.entries {
                let term = entry.term.to_ascii_lowercase();
                if term.len() < 3
                    || term.len() > 16
                    || !term
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                {
                    return Err("Moderation dictionary contains an invalid entry.".to_string());
                }
                match entry.match_policy.as_str() {
                    "exact" => {
                        exact.insert(term);
                    }
                    "normalized" => {
                        normalized.insert(term);
                    }
                    "segment" => {
                        segments.insert(term);
                    }
                    "restricted_substring" => restricted_substrings.push(term),
                    _ => {
                        return Err(
                            "Moderation dictionary contains an invalid match policy.".to_string()
                        )
                    }
                }
            }
        }
        let exceptions: Vec<String> =
            serde_json::from_str(include_str!("../resources/moderation/exceptions.json"))
                .map_err(|_| "Moderation exceptions failed to load.".to_string())?;
        let reserved: Vec<String> =
            serde_json::from_str(include_str!("../resources/moderation/reserved-names.json"))
                .map_err(|_| "Reserved identities failed to load.".to_string())?;
        let exceptions = exceptions
            .into_iter()
            .map(|name| normalize_for_moderation(&name, &substitutions).replace('_', ""))
            .collect();
        let reserved = reserved
            .into_iter()
            .map(|name| normalize_for_moderation(&name, &substitutions).replace('_', ""))
            .collect();
        Ok(Self {
            exact,
            normalized,
            segments,
            restricted_substrings,
            exceptions,
            reserved,
            substitutions,
            remove_underscores_for_segments: normalization.remove_underscores_for_segments,
        })
    }

    pub fn engine() -> Result<&'static Self, String> {
        static ENGINE: OnceLock<Result<ModerationEngine, String>> = OnceLock::new();
        ENGINE
            .get_or_init(ModerationEngine::load)
            .as_ref()
            .map_err(|error| error.clone())
    }

    pub fn is_reserved(&self, username: &str) -> bool {
        let raw = username.to_ascii_lowercase().replace('_', "");
        if self
            .reserved
            .iter()
            .any(|reserved| reserved_matches_name(&raw, reserved))
        {
            return true;
        }

        let prefix = raw.trim_end_matches(|character: char| character.is_ascii_digit());
        if prefix.len() < raw.len() {
            let normalized_prefix = normalize_for_moderation(prefix, &self.substitutions);
            return self
                .reserved
                .iter()
                .any(|reserved| normalized_prefix == *reserved);
        }

        let normalized = normalize_for_moderation(&raw, &self.substitutions);
        self.reserved.iter().any(|reserved| normalized == *reserved)
    }

    pub fn is_inappropriate(&self, username: &str) -> bool {
        let lower = username.to_ascii_lowercase();
        let normalized = normalize_for_moderation(username, &self.substitutions);
        let collapsed = collapse_repeated_characters(&normalized);
        let exception = if self.remove_underscores_for_segments {
            normalized.replace('_', "")
        } else {
            normalized.clone()
        };
        if self.exceptions.contains(&exception) {
            return false;
        }
        let normalized_without_separators = if self.remove_underscores_for_segments {
            normalized.replace('_', "")
        } else {
            normalized.clone()
        };
        let collapsed_without_separators = if self.remove_underscores_for_segments {
            collapsed.replace('_', "")
        } else {
            collapsed.clone()
        };
        if self.exact.iter().any(|term| {
            [
                lower.as_str(),
                normalized.as_str(),
                normalized_without_separators.as_str(),
            ]
            .contains(&term.as_str())
                || collapsed == *term
                || collapsed_without_separators == *term
        }) {
            return true;
        }
        if self
            .normalized
            .iter()
            .chain(self.segments.iter())
            .any(|term| {
                starts_at_username_boundary(&normalized, term, self.remove_underscores_for_segments)
                    || starts_at_username_boundary(
                        &collapsed,
                        term,
                        self.remove_underscores_for_segments,
                    )
            })
        {
            return true;
        }
        self.restricted_substrings.iter().any(|term| {
            let term_without_separators = if self.remove_underscores_for_segments {
                term.replace('_', "")
            } else {
                term.clone()
            };
            normalized.contains(term)
                || normalized_without_separators.contains(&term_without_separators)
        })
    }
}

fn reserved_matches_name(username: &str, reserved: &str) -> bool {
    username
        .strip_prefix(reserved)
        .is_some_and(|suffix| suffix.is_empty() || suffix.bytes().all(|byte| byte.is_ascii_digit()))
}

fn starts_at_username_boundary(username: &str, term: &str, remove_underscores: bool) -> bool {
    let term = if remove_underscores {
        term.replace('_', "")
    } else {
        term.to_string()
    };
    if term.is_empty() {
        return false;
    }
    for (start, _) in username.char_indices() {
        if start > 0 && username.as_bytes()[start - 1] != b'_' {
            continue;
        }
        let mut cursor = start;
        let mut matched = true;
        for character in term.bytes() {
            while remove_underscores && username.as_bytes().get(cursor) == Some(&b'_') {
                cursor += 1;
            }
            if username.as_bytes().get(cursor).copied() != Some(character) {
                matched = false;
                break;
            }
            cursor += 1;
        }
        if !matched {
            continue;
        }
        if cursor == username.len() || username.as_bytes().get(cursor) == Some(&b'_') {
            return true;
        }
        let remaining = username[cursor..].split('_').next().unwrap_or_default();
        if [
            "ed", "er", "ers", "face", "head", "hole", "ing", "s", "wipe",
        ]
        .contains(&remaining)
        {
            return true;
        }
    }
    false
}

pub fn validate_format(username: &str) -> Result<(), &'static str> {
    if username.is_empty() {
        return Err(EMPTY_USERNAME);
    }
    if !username
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return Err(INVALID_USERNAME_CHARACTERS);
    }
    if username.len() < 3 {
        return Err(USERNAME_TOO_SHORT);
    }
    if username.len() > 16 {
        return Err(USERNAME_TOO_LONG);
    }
    if username.bytes().all(|byte| byte == b'_') {
        return Err(USERNAME_REQUIRES_ALPHANUMERIC);
    }
    Ok(())
}

pub fn validate_moderation(username: &str) -> Result<(), &'static str> {
    let engine = ModerationEngine::engine().map_err(|_| VALIDATION_UNAVAILABLE)?;
    if engine.is_reserved(username) {
        return Err(RESERVED_USERNAME);
    }
    if engine.is_inappropriate(username) {
        return Err(INAPPROPRIATE_USERNAME);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        collapse_repeated_characters, validate_format, validate_moderation, ModerationEngine,
    };

    #[test]
    fn validates_minecraft_name_format() {
        assert!(validate_format("Ab1").is_ok());
        assert!(validate_format("Abcdefghijklmnop").is_ok());
        assert_eq!(validate_format(""), Err(super::EMPTY_USERNAME));
        assert_eq!(validate_format("ab"), Err(super::USERNAME_TOO_SHORT));
        assert_eq!(
            validate_format("abcdefghijklmnopq"),
            Err(super::USERNAME_TOO_LONG)
        );
        for name in ["bad name", "name-", "name!", "plаyer", "___"] {
            assert!(validate_format(name).is_err(), "{name}");
        }
    }

    #[test]
    fn moderation_catches_boundary_obfuscations_without_embedded_substring_matches() {
        for name in ["Fuck", "f_u_c_k", "fuuuck", "fuck_you", "sh1t", "b1tch"] {
            assert!(validate_moderation(name).is_err(), "{name}");
        }
        for name in ["Classic", "Assistant", "Scunthorpe", "grassblock"] {
            assert!(validate_moderation(name).is_ok(), "{name}");
        }
    }

    #[test]
    fn repeated_letter_normalization_collapses_obfuscating_runs() {
        assert_eq!(collapse_repeated_characters("fuuuck"), "fuck");
    }

    #[test]
    fn reserved_brand_names_and_numeric_impersonation_suffixes_are_rejected() {
        let engine = ModerationEngine::engine().unwrap();
        for name in [
            "FableLauncher",
            "fable_launcher",
            "FableLauncher123",
            "F4bleLauncher123",
        ] {
            assert!(engine.is_reserved(name), "{name}");
            assert_eq!(validate_moderation(name), Err(super::RESERVED_USERNAME));
        }
        assert!(!engine.is_reserved("FableLauncherPlayer"));
    }
}
