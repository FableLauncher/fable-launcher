fn main() {
    println!("cargo:rerun-if-env-changed=FABLE_TAURI_UPDATER_ENABLED");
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

    let updater_enabled =
        std::env::var("FABLE_TAURI_UPDATER_ENABLED").is_ok_and(|value| value == "1");
    println!("cargo:rustc-env=FABLE_TAURI_UPDATER_ENABLED={updater_enabled}");
    tauri_build::build()
}
