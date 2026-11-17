// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use super::manager::DownloadUrlPolicy;
use reqwest::{Response, Url};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

const MODRINTH_DOWNLOAD_HOSTS: &[&str] = &["cdn.modrinth.com"];
const MINECRAFT_DOWNLOAD_HOSTS: &[&str] = &[
    "launcher.mojang.com",
    "launchermeta.mojang.com",
    "piston-data.mojang.com",
    "piston-meta.mojang.com",
    "resources.download.minecraft.net",
    "libraries.minecraft.net",
    "repo.maven.apache.org",
    "repo1.maven.org",
];
const FABRIC_DOWNLOAD_HOSTS: &[&str] = &[
    "maven.fabricmc.net",
    "libraries.minecraft.net",
    "repo.maven.apache.org",
    "repo1.maven.org",
];
const FORGE_DOWNLOAD_HOSTS: &[&str] = &[
    "maven.minecraftforge.net",
    "libraries.minecraft.net",
    "repo.maven.apache.org",
    "repo1.maven.org",
];
const NEOFORGE_DOWNLOAD_HOSTS: &[&str] = &[
    "maven.neoforged.net",
    "libraries.minecraft.net",
    "repo.maven.apache.org",
    "repo1.maven.org",
];
const QUILT_DOWNLOAD_HOSTS: &[&str] = &[
    "maven.quiltmc.org",
    "libraries.minecraft.net",
    "repo.maven.apache.org",
    "repo1.maven.org",
];
const TEMURIN_DOWNLOAD_HOSTS: &[&str] = &[
    "api.adoptium.net",
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];
const ZULU_DOWNLOAD_HOSTS: &[&str] = &["api.azul.com", "cdn.azul.com"];
const MAX_REDIRECTS: usize = 5;

fn policy_hosts(policy: DownloadUrlPolicy) -> &'static [&'static str] {
    match policy {
        DownloadUrlPolicy::Minecraft => MINECRAFT_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::Fabric => FABRIC_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::Forge => FORGE_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::NeoForge => NEOFORGE_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::Quilt => QUILT_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::Temurin => TEMURIN_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::Zulu => ZULU_DOWNLOAD_HOSTS,
        DownloadUrlPolicy::Modrinth => MODRINTH_DOWNLOAD_HOSTS,
    }
}

pub fn validate_download_url(value: &str, policy: DownloadUrlPolicy) -> Result<Url, String> {
    validate_url(value, policy, false)
}

fn validate_url(value: &str, policy: DownloadUrlPolicy, is_redirect: bool) -> Result<Url, String> {
    let url =
        Url::parse(value).map_err(|_| "Provider returned an invalid download URL.".to_string())?;
    let host = url
        .host_str()
        .map(|host| host.strip_suffix('.').unwrap_or(host))
        .filter(|host| policy_hosts(policy).contains(host))
        .ok_or_else(|| "Provider returned a download URL from an unsupported host.".to_string())?;

    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || host.parse::<IpAddr>().is_ok()
    {
        return Err("Provider returned an insecure or invalid download URL.".to_string());
    }

    match policy {
        DownloadUrlPolicy::Temurin => {
            let allowed = match host {
                "api.adoptium.net" => {
                    url.path().starts_with("/v3/assets/") || url.path().starts_with("/v3/binary/")
                }
                "github.com" => is_temurin_release_url(url.path()),
                "release-assets.githubusercontent.com" | "objects.githubusercontent.com" => {
                    is_redirect
                }
                _ => false,
            };
            if !allowed {
                return Err("Eclipse Temurin returned an unexpected runtime URL.".to_string());
            }
        }
        DownloadUrlPolicy::Zulu => {
            let allowed = match host {
                "api.azul.com" => url.path().starts_with("/metadata/v1/zulu/packages/"),
                "cdn.azul.com" => url.path().starts_with("/zulu/bin/"),
                _ => false,
            };
            if !allowed {
                return Err("Azul returned an unexpected runtime URL.".to_string());
            }
        }
        _ => {}
    }

    Ok(url)
}

fn is_temurin_release_url(path: &str) -> bool {
    let segments = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    segments.len() >= 5
        && segments[0] == "adoptium"
        && [
            "temurin8-binaries",
            "temurin16-binaries",
            "temurin17-binaries",
            "temurin21-binaries",
            "temurin25-binaries",
        ]
        .contains(&segments[1])
        && segments[2] == "releases"
        && segments[3] == "download"
}

pub fn validate_modrinth_download_url(value: &str) -> Result<Url, String> {
    validate_download_url(value, DownloadUrlPolicy::Modrinth)
}

fn is_public_address(address: SocketAddr) -> bool {
    match address.ip() {
        IpAddr::V4(ip) => is_public_ipv4(ip),
        IpAddr::V6(ip) => is_public_ipv6(ip),
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let value = u32::from(ip);
    const NON_PUBLIC_RANGES: &[(u32, u8)] = &[
        (0x0000_0000, 8),  // "This network"
        (0x0a00_0000, 8),  // Private use
        (0x6440_0000, 10), // Shared address space
        (0x7f00_0000, 8),  // Loopback
        (0xa9fe_0000, 16), // Link-local
        (0xac10_0000, 12), // Private use
        (0xc000_0000, 24), // IETF protocol assignments
        (0xc000_0200, 24), // Documentation
        (0xc058_6300, 24), // 6to4 relay anycast
        (0xc0a8_0000, 16), // Private use
        (0xc612_0000, 15), // Benchmarking
        (0xc633_6400, 24), // Documentation
        (0xcb00_7100, 24), // Documentation
        (0xe000_0000, 4),  // Multicast
        (0xf000_0000, 4),  // Reserved
    ];

    !NON_PUBLIC_RANGES.iter().any(|(network, prefix)| {
        let mask = u32::MAX << (32 - prefix);
        value & mask == network & mask
    })
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    let is_global_unicast = segments[0] & 0xe000 == 0x2000;
    let is_documentation = segments[0] == 0x2001 && segments[1] == 0x0db8
        || segments[0] == 0x3fff && segments[1] & 0xfff0 == 0;
    let is_special_assignment = segments[0] == 0x2001 && segments[1] <= 0x01ff;
    let is_6to4 = segments[0] == 0x2002;

    is_global_unicast && !is_documentation && !is_special_assignment && !is_6to4
}

async fn resolve_public_addresses(url: &Url) -> Result<Vec<SocketAddr>, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "Provider returned an invalid download host.".to_string())?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "Provider returned an invalid download port.".to_string())?;
    let addresses = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| "Resolving the provider download host timed out.".to_string())?
    .map_err(|_| "Unable to resolve the provider download host.".to_string())?
    .collect::<Vec<_>>();
    if addresses.is_empty() || addresses.iter().any(|address| !is_public_address(*address)) {
        return Err("Provider download host resolved to a non-public address.".to_string());
    }
    Ok(addresses)
}

fn redirect_destination(
    current: &Url,
    location: &str,
    policy: DownloadUrlPolicy,
) -> Result<Url, String> {
    let next = current
        .join(location)
        .map_err(|_| "Provider returned an invalid download redirect.".to_string())?;
    validate_url(next.as_str(), policy, true)
}

pub async fn get_download_response(
    value: &str,
    policy: DownloadUrlPolicy,
) -> Result<Response, String> {
    request_download_response(value, policy, reqwest::Method::GET).await
}

pub async fn head_download_response(
    value: &str,
    policy: DownloadUrlPolicy,
) -> Result<Response, String> {
    request_download_response(value, policy, reqwest::Method::HEAD).await
}

async fn request_download_response(
    value: &str,
    policy: DownloadUrlPolicy,
    method: reqwest::Method,
) -> Result<Response, String> {
    let mut current = validate_download_url(value, policy)?;

    for redirect_count in 0..=MAX_REDIRECTS {
        let addresses = resolve_public_addresses(&current).await?;
        let host = current
            .host_str()
            .ok_or_else(|| "Provider returned an invalid download host.".to_string())?;
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .timeout(std::time::Duration::from_secs(600))
            .user_agent(concat!("Fable Launcher/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .resolve_to_addrs(host, &addresses)
            .build()
            .map_err(|_| "Unable to prepare the provider download request.".to_string())?;
        let response = client
            .request(method.clone(), current.clone())
            .send()
            .await
            .map_err(|_| "Unable to download the provider file.".to_string())?;

        if response.status().is_redirection() {
            if redirect_count == MAX_REDIRECTS {
                return Err("Provider download exceeded the redirect limit.".to_string());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "Provider returned an invalid download redirect.".to_string())?;
            current = redirect_destination(&current, location, policy)?;
            continue;
        }

        return Ok(response);
    }

    Err("Provider download exceeded the redirect limit.".to_string())
}

pub async fn get_modrinth_download(value: &str) -> Result<Response, String> {
    get_download_response(value, DownloadUrlPolicy::Modrinth).await
}

#[cfg(test)]
mod tests {
    use super::{
        is_public_address, redirect_destination, resolve_public_addresses, validate_download_url,
        validate_modrinth_download_url, MODRINTH_DOWNLOAD_HOSTS,
    };
    use crate::downloads::DownloadUrlPolicy;
    use reqwest::Url;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

    #[test]
    fn allows_only_the_documented_modrinth_download_host() {
        assert_eq!(MODRINTH_DOWNLOAD_HOSTS, ["cdn.modrinth.com"]);
        assert!(validate_modrinth_download_url("https://cdn.modrinth.com/data/file.jar").is_ok());
        assert!(validate_modrinth_download_url("https://cdn.modrinth.com./file.jar").is_ok());
        assert!(
            validate_modrinth_download_url("https://cdn.modrinth.com.evil.example/file.jar")
                .is_err()
        );
        assert!(validate_modrinth_download_url("https://mirror.example.org/file.jar").is_err());
    }

    #[test]
    fn rejects_unsupported_schemes_malformed_urls_credentials_and_ports() {
        for value in [
            "http://cdn.modrinth.com/file.jar",
            "file:///C:/Windows/win.ini",
            "ftp://cdn.modrinth.com/file.jar",
            "https://cdn.modrinth.com:444/file.jar",
            "https://user@cdn.modrinth.com/file.jar",
            "https://cdn.modrinth.com/file.jar#fragment",
            "https://[::1]/file.jar",
            "https://127.0.0.1/file.jar",
            "https://",
        ] {
            assert!(validate_modrinth_download_url(value).is_err(), "{value}");
        }
        assert!(validate_modrinth_download_url("https://cdn.modrinth.com:443/file.jar").is_ok());
    }

    #[test]
    fn rejects_non_public_ipv4_and_ipv6_resolution_results() {
        for ip in [
            Ipv4Addr::new(127, 0, 0, 1),
            Ipv4Addr::new(10, 1, 2, 3),
            Ipv4Addr::new(172, 16, 0, 1),
            Ipv4Addr::new(192, 168, 1, 1),
            Ipv4Addr::new(169, 254, 1, 1),
            Ipv4Addr::new(100, 64, 0, 1),
        ] {
            assert!(!is_public_address(SocketAddr::new(IpAddr::V4(ip), 443)));
        }
        for ip in [
            Ipv6Addr::LOCALHOST,
            "fc00::1".parse().unwrap(),
            "fe80::1".parse().unwrap(),
            "2001:db8::1".parse().unwrap(),
            "::ffff:192.168.1.1".parse().unwrap(),
        ] {
            assert!(!is_public_address(SocketAddr::new(IpAddr::V6(ip), 443)));
        }
        assert!(is_public_address(SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)),
            443
        )));
        assert!(is_public_address(SocketAddr::new(
            IpAddr::V6("2606:4700:4700::1111".parse().unwrap()),
            443
        )));
    }

    #[test]
    fn rejects_redirects_to_unlisted_hosts_and_private_destinations() {
        let current = validate_modrinth_download_url("https://cdn.modrinth.com/file.jar").unwrap();
        assert!(redirect_destination(
            &current,
            "https://evil.example/file.jar",
            DownloadUrlPolicy::Modrinth
        )
        .is_err());
        assert!(redirect_destination(
            &current,
            "http://cdn.modrinth.com/file.jar",
            DownloadUrlPolicy::Modrinth
        )
        .is_err());
        assert!(redirect_destination(
            &current,
            "https://127.0.0.1/file.jar",
            DownloadUrlPolicy::Modrinth
        )
        .is_err());
        assert!(redirect_destination(
            &current,
            "//cdn.modrinth.com/new-file.jar",
            DownloadUrlPolicy::Modrinth
        )
        .is_ok());
    }

    #[test]
    fn provider_download_policies_allow_expected_hosts_and_reject_cross_provider_urls() {
        for (policy, valid) in [
            (
                DownloadUrlPolicy::Minecraft,
                "https://resources.download.minecraft.net/ab/file",
            ),
            (
                DownloadUrlPolicy::Fabric,
                "https://maven.fabricmc.net/group/artifact/1.jar",
            ),
            (
                DownloadUrlPolicy::Forge,
                "https://maven.minecraftforge.net/group/artifact/1.jar",
            ),
            (
                DownloadUrlPolicy::NeoForge,
                "https://maven.neoforged.net/releases/group/artifact/1.jar",
            ),
            (
                DownloadUrlPolicy::Quilt,
                "https://maven.quiltmc.org/repository/release/group/artifact/1.jar",
            ),
            (
                DownloadUrlPolicy::Temurin,
                "https://github.com/adoptium/temurin21-binaries/releases/download/jdk/file.zip",
            ),
            (
                DownloadUrlPolicy::Zulu,
                "https://cdn.azul.com/zulu/bin/file.zip",
            ),
        ] {
            assert!(validate_download_url(valid, policy).is_ok(), "{valid}");
            assert!(validate_download_url("https://attacker.example/file", policy).is_err());
            assert!(validate_download_url("https://127.0.0.1/file", policy).is_err());
        }
    }

    #[test]
    fn rejects_insecure_or_malformed_provider_urls_and_unexpected_provider_paths() {
        for value in [
            "http://maven.fabricmc.net/file.jar",
            "ftp://maven.fabricmc.net/file.jar",
            "https://maven.fabricmc.net:444/file.jar",
            "https://user:pass@maven.fabricmc.net/file.jar",
            "https://maven.fabricmc.net/file.jar#fragment",
            "https://",
        ] {
            assert!(
                validate_download_url(value, DownloadUrlPolicy::Fabric).is_err(),
                "{value}"
            );
        }
        assert!(validate_download_url(
            "https://github.com/untrusted/project/releases/download/x/file.zip",
            DownloadUrlPolicy::Temurin
        )
        .is_err());
        assert!(validate_download_url(
            "https://cdn.azul.com/unexpected/file.zip",
            DownloadUrlPolicy::Zulu
        )
        .is_err());
        assert!(validate_download_url(
            "https://release-assets.githubusercontent.com/download/file.zip",
            DownloadUrlPolicy::Temurin
        )
        .is_err());
    }

    #[test]
    fn validates_java_provider_redirects_against_the_provider_chain() {
        let temurin = validate_download_url(
            "https://github.com/adoptium/temurin21-binaries/releases/download/jdk/file.zip",
            DownloadUrlPolicy::Temurin,
        )
        .unwrap();
        assert!(redirect_destination(
            &temurin,
            "https://release-assets.githubusercontent.com/asset/file",
            DownloadUrlPolicy::Temurin,
        )
        .is_ok());
        assert!(redirect_destination(
            &temurin,
            "https://github.com/attacker/project/releases/download/x/file.zip",
            DownloadUrlPolicy::Temurin,
        )
        .is_err());
        assert!(redirect_destination(
            &temurin,
            "http://release-assets.githubusercontent.com/asset/file",
            DownloadUrlPolicy::Temurin,
        )
        .is_err());
    }

    #[tokio::test]
    async fn rejects_dns_resolution_failures_for_reserved_invalid_hosts() {
        let url = Url::parse("https://does-not-resolve.invalid/file").unwrap();
        assert!(resolve_public_addresses(&url).await.is_err());
    }
}
