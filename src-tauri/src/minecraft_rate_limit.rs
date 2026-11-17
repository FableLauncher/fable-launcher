// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use reqwest::header::{HeaderMap, RETRY_AFTER};
use std::time::SystemTime;

const RATE_LIMIT_MARKER: &str = "FABLE_RATE_LIMIT:";

pub(crate) fn parse_retry_after(headers: &HeaderMap, now: SystemTime) -> Option<u64> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(seconds.saturating_mul(1_000));
    }
    let retry_at = httpdate::parse_http_date(value).ok()?;
    Some(
        retry_at
            .duration_since(now)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64,
    )
}

pub(crate) fn format_rate_limit_error(
    endpoint: &str,
    retry_after_ms: Option<u64>,
    operation: &str,
) -> String {
    let details = serde_json::json!({
        "endpoint": endpoint,
        "retryAfterMs": retry_after_ms,
    });
    format!(
        "Minecraft is rate limiting {operation} requests at {endpoint}. {RATE_LIMIT_MARKER}{details}"
    )
}

pub(crate) fn response_rate_limit_error(response: &reqwest::Response, operation: &str) -> String {
    let endpoint = endpoint_host_path(response.url());
    let retry_after_ms = parse_retry_after(response.headers(), SystemTime::now());
    eprintln!(
        "[minecraft-rate-limit] status=429 endpoint={endpoint} retry_after_ms={retry_after_ms:?}"
    );
    format_rate_limit_error(&endpoint, retry_after_ms, operation)
}

fn endpoint_host_path(url: &reqwest::Url) -> String {
    let host = url.host_str().unwrap_or("unknown");
    let port = url
        .port()
        .map(|value| format!(":{value}"))
        .unwrap_or_default();
    format!("{}://{host}{port}{}", url.scheme(), url.path())
}

#[cfg(test)]
mod tests {
    use super::{format_rate_limit_error, parse_retry_after};
    use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn retry_after_accepts_delta_seconds_and_http_dates() {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("12"));
        let now = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        assert_eq!(parse_retry_after(&headers, now), Some(12_000));

        headers.insert(
            RETRY_AFTER,
            HeaderValue::from_static("Tue, 14 Nov 2023 22:13:25 GMT"),
        );
        assert_eq!(parse_retry_after(&headers, now), Some(5_000));
    }

    #[test]
    fn invalid_or_past_retry_after_values_do_not_extend_the_minimum_cooldown() {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("not-a-date"));
        let now = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        assert_eq!(parse_retry_after(&headers, now), None);

        headers.insert(
            RETRY_AFTER,
            HeaderValue::from_static("Tue, 14 Nov 2023 22:13:19 GMT"),
        );
        assert_eq!(parse_retry_after(&headers, now), Some(0));
    }

    #[test]
    fn rate_limit_error_includes_the_exact_endpoint_and_retry_duration() {
        let message = format_rate_limit_error(
            "https://api.minecraftservices.com/minecraft/profile",
            Some(12_000),
            "profile refresh",
        );
        assert!(message.contains("https://api.minecraftservices.com/minecraft/profile"));
        assert!(message.contains("FABLE_RATE_LIMIT:"));
        let payload = message.split("FABLE_RATE_LIMIT:").nth(1).unwrap();
        let details: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(
            details["endpoint"],
            "https://api.minecraftservices.com/minecraft/profile"
        );
        assert_eq!(details["retryAfterMs"], 12_000);
    }
}
