// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub enum OwnerEpoch {
    Legacy,
    Importing,
    Native,
    Exporting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum JobKind {
    Minecraft,
    Repair,
    ModpackInstance,
    FabricApi,
    ContentUpdate,
    Content,
    Modpack,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyJobSummary {
    pub id: String,
    pub dedupe_key: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<JobKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LegacyQueueSnapshot {
    pub raw: serde_json::Value,
    pub raw_json: String,
    pub sha256: String,
    pub jobs: Vec<LegacyJobSummary>,
}
