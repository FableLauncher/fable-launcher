// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

pub const INSTANCE_INSTALL_FAILED: &str = "INSTANCE_INSTALL_FAILED";
pub const LAUNCHER_PROFILE_DIRECTORY_MISSING: &str = "LAUNCHER_PROFILE_DIRECTORY_MISSING";
pub const LAUNCHER_PROFILE_DIRECTORY_INACCESSIBLE: &str = "LAUNCHER_PROFILE_DIRECTORY_INACCESSIBLE";
pub const LAUNCHER_PROFILES_NOT_FOUND: &str = "LAUNCHER_PROFILES_NOT_FOUND";
pub const LAUNCHER_METADATA_INVALID: &str = "LAUNCHER_METADATA_INVALID";
pub const LAUNCHER_FORMAT_UNSUPPORTED: &str = "LAUNCHER_FORMAT_UNSUPPORTED";
pub const LAUNCHER_DISCOVERY_FAILED: &str = "LAUNCHER_DISCOVERY_FAILED";

#[derive(Debug, Serialize)]
pub struct StructuredError {
    pub code: &'static str,
    pub params: BTreeMap<String, Value>,
    #[serde(skip_serializing)]
    pub technical_detail: String,
}

pub fn instance_install_failed(
    instance_name: impl Into<String>,
    technical_detail: impl Into<String>,
) -> StructuredError {
    let mut params = BTreeMap::new();
    params.insert(
        "instanceName".to_owned(),
        Value::String(instance_name.into()),
    );

    StructuredError {
        code: INSTANCE_INSTALL_FAILED,
        params,
        technical_detail: technical_detail.into(),
    }
}

pub fn launcher_import_error(
    code: &'static str,
    stage: &'static str,
    technical_detail: impl Into<String>,
) -> StructuredError {
    let mut params = BTreeMap::new();
    params.insert("stage".to_owned(), Value::String(stage.to_owned()));

    StructuredError {
        code,
        params,
        technical_detail: technical_detail.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        instance_install_failed, launcher_import_error, INSTANCE_INSTALL_FAILED,
        LAUNCHER_METADATA_INVALID,
    };

    #[test]
    fn instance_install_error_serializes_stable_code_and_params_but_not_technical_detail() {
        let error = instance_install_failed("Skyblock", "token=do-not-display");
        let serialized = serde_json::to_value(&error).expect("structured error should serialize");

        assert_eq!(serialized["code"], INSTANCE_INSTALL_FAILED);
        assert_eq!(serialized["params"]["instanceName"], "Skyblock");
        assert_eq!(error.technical_detail, "token=do-not-display");
        assert!(serialized.get("technicalDetail").is_none());
        assert!(serialized.get("technical_detail").is_none());
        assert!(!serialized.to_string().contains("token=do-not-display"));
    }

    #[test]
    fn launcher_import_error_serializes_safe_stage_without_technical_paths() {
        let error = launcher_import_error(
            LAUNCHER_METADATA_INVALID,
            "databaseMetadata",
            r"C:\Users\private\AppData\ModrinthApp\app.db",
        );
        let serialized = serde_json::to_value(&error).expect("structured error should serialize");

        assert_eq!(serialized["code"], LAUNCHER_METADATA_INVALID);
        assert_eq!(serialized["params"]["stage"], "databaseMetadata");
        assert!(!serialized.to_string().contains(r"C:\Users\private"));
    }
}
