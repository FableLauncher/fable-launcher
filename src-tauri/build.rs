fn main() {
    println!("cargo:rerun-if-env-changed=FABLE_TAURI_UPDATER_ENABLED");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_MANIFEST_URL");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_TRUSTED_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_TRUSTED_KEY_ID");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_TRUST_MODE");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_TEST_TRUSTED_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_TEST_TRUSTED_KEY_ID");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_TEST_KEY_IDS");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_PRODUCTION_KEY_IDS");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_REVOKED_KEY_IDS");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_CHANNEL");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_READ_ONLY_CHECK_ENABLED");
    println!("cargo:rerun-if-env-changed=FABLE_INNO_READ_ONLY_HARNESS_ENABLED");
    println!("cargo:rustc-check-cfg=cfg(fable_inno_read_only_check)");
    println!("cargo:rustc-check-cfg=cfg(fable_inno_read_only_harness)");
    println!("cargo:rerun-if-changed=../src/config/appVersion.ts");
    let version_config = std::fs::read_to_string("../src/config/appVersion.ts")
        .expect("unable to read appVersion.ts");
    let app_version_object = version_config
        .split("} as const")
        .next()
        .expect("APP_VERSION object declaration is missing");
    let beta_values = app_version_object
        .lines()
        .filter_map(|line| line.trim().strip_prefix("beta:"))
        .map(|value| value.trim().trim_end_matches(','))
        .collect::<Vec<_>>();
    let channel = match beta_values.as_slice() {
        ["true"] => "beta",
        ["false"] => "stable",
        _ => panic!("APP_VERSION.beta must explicitly select the beta or stable update channel"),
    };
    println!("cargo:rustc-env=FABLE_UPDATE_CHANNEL={channel}");

    let expected_manifest_url = match channel {
        "beta" => "https://github.com/FableLauncher/Installer/releases/download/Beta/FableLauncher-Inno-update.json",
        "stable" => "https://github.com/FableLauncher/Installer/releases/download/Release/FableLauncher-Inno-update.json",
        _ => unreachable!(),
    };
    if let Ok(configured_channel) = std::env::var("FABLE_INNO_CHANNEL") {
        if !configured_channel.trim().is_empty() && configured_channel.trim() != channel {
            panic!("FABLE_INNO_CHANNEL must match the compiled application channel");
        }
    }
    if let Ok(configured_endpoint) = std::env::var("FABLE_INNO_MANIFEST_URL") {
        if !configured_endpoint.trim().is_empty()
            && configured_endpoint.trim() != expected_manifest_url
        {
            panic!("FABLE_INNO_MANIFEST_URL must exactly match the compiled channel endpoint");
        }
    }

    let updater_enabled =
        std::env::var("FABLE_TAURI_UPDATER_ENABLED").is_ok_and(|value| value == "1");
    println!("cargo:rustc-env=FABLE_TAURI_UPDATER_ENABLED={updater_enabled}");
    println!(
        "cargo:rustc-env=FABLE_INNO_MANIFEST_URL={}",
        std::env::var("FABLE_INNO_MANIFEST_URL").unwrap_or_default()
    );
    let trust_mode =
        std::env::var("FABLE_INNO_TRUST_MODE").unwrap_or_else(|_| "production".to_string());
    let production_key = std::env::var("FABLE_INNO_TRUSTED_PUBLIC_KEY").unwrap_or_default();
    let production_key_id = std::env::var("FABLE_INNO_TRUSTED_KEY_ID").unwrap_or_default();
    let test_key = std::env::var("FABLE_INNO_TEST_TRUSTED_PUBLIC_KEY").unwrap_or_default();
    let test_key_id = std::env::var("FABLE_INNO_TEST_TRUSTED_KEY_ID").unwrap_or_default();
    let test_key_ids = std::env::var("FABLE_INNO_TEST_KEY_IDS").unwrap_or_default();
    let production_key_ids = std::env::var("FABLE_INNO_PRODUCTION_KEY_IDS").unwrap_or_default();
    let (selected_key, selected_key_id, trust_source) = match trust_mode.as_str() {
        "production" => {
            if !test_key.trim().is_empty() || !test_key_id.trim().is_empty() {
                panic!("test Inno trust variables are forbidden in production mode");
            }
            if (!production_key.trim().is_empty() || !production_key_id.trim().is_empty())
                && !production_key_ids
                    .split(',')
                    .map(str::trim)
                    .any(|value| value == production_key_id.trim())
            {
                panic!("production Inno trust requires FABLE_INNO_PRODUCTION_KEY_IDS containing the active key ID");
            }
            (&production_key, &production_key_id, "production")
        }
        "test" => {
            if !production_key.trim().is_empty() || !production_key_id.trim().is_empty() {
                panic!("production Inno trust variables are forbidden in test mode");
            }
            if test_key.trim().is_empty()
                || test_key_id.trim().is_empty()
                || !test_key_ids
                    .split(',')
                    .map(str::trim)
                    .any(|value| value == test_key_id.trim())
            {
                panic!("test Inno trust mode requires the test key pair and FABLE_INNO_TEST_KEY_IDS containing the active key ID");
            }
            (&test_key, &test_key_id, "test")
        }
        _ => panic!("FABLE_INNO_TRUST_MODE must be exactly production or test"),
    };
    println!("cargo:rustc-env=FABLE_INNO_TRUST_MODE={trust_mode}");
    println!("cargo:rustc-env=FABLE_INNO_TRUST_SOURCE={trust_source}");
    println!("cargo:rustc-env=FABLE_INNO_TRUSTED_PUBLIC_KEY={selected_key}");
    println!("cargo:rustc-env=FABLE_INNO_TRUSTED_KEY_ID={selected_key_id}");
    println!("cargo:rustc-env=FABLE_INNO_TEST_KEY_IDS={}", test_key_ids);
    println!(
        "cargo:rustc-env=FABLE_INNO_PRODUCTION_KEY_IDS={}",
        production_key_ids
    );
    println!(
        "cargo:rustc-env=FABLE_INNO_REVOKED_KEY_IDS={}",
        std::env::var("FABLE_INNO_REVOKED_KEY_IDS").unwrap_or_default()
    );
    println!("cargo:rustc-env=FABLE_INNO_CHANNEL={}", channel);
    let read_only_check_enabled = trust_mode == "test"
        && std::env::var("FABLE_INNO_READ_ONLY_CHECK_ENABLED").is_ok_and(|value| value == "1");
    if read_only_check_enabled {
        println!("cargo:rustc-cfg=fable_inno_read_only_check");
    }

    let read_only_harness_value = std::env::var("FABLE_INNO_READ_ONLY_HARNESS_ENABLED")
        .unwrap_or_default()
        .trim()
        .to_string();
    let read_only_harness_enabled = match read_only_harness_value.as_str() {
        "" | "0" => false,
        "1" => true,
        _ => panic!("FABLE_INNO_READ_ONLY_HARNESS_ENABLED must be exactly 0 or 1"),
    };
    if read_only_harness_enabled {
        if trust_mode != "test" {
            panic!("FABLE_INNO_READ_ONLY_HARNESS_ENABLED requires test trust mode for the harness build");
        }
        if !read_only_check_enabled {
            panic!("FABLE_INNO_READ_ONLY_HARNESS_ENABLED requires read-only checking to be enabled for the harness build");
        }
        println!("cargo:rustc-cfg=fable_inno_read_only_harness");
    }
    println!(
        "cargo:rustc-env=FABLE_INNO_READ_ONLY_HARNESS_ENABLED={}",
        if read_only_harness_enabled { "1" } else { "0" }
    );
    tauri_build::build()
}
