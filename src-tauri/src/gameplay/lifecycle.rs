// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Mutex;

use super::operations::{OperationRecord, OperationRegistry};

const UI_SNAPSHOT_SCHEMA_VERSION: u32 = 1;
const MAX_UI_SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;
const MAX_UI_SCROLL_POSITION: f64 = 10_000_000.0;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiSessionSnapshot {
    schema_version: u32,
    snapshot_id: String,
    source_generation: u64,
    ticket: u64,
    route: UiRouteSnapshot,
    window: UiWindowSnapshot,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UiRouteSnapshot {
    page: String,
    selected_instance_id: Option<String>,
    instance_detail_id: Option<String>,
    detail_tab: Option<String>,
    settings_open: bool,
    settings_category: Option<String>,
    main_scroll_top: f64,
    settings_scroll_top: f64,
    #[serde(default)]
    page_state: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UiWindowSnapshot {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
    fullscreen: bool,
}

impl UiSessionSnapshot {
    pub fn parse(raw: &str, generation: u64, ticket: u64) -> Result<Self, String> {
        if raw.len() > MAX_UI_SNAPSHOT_BYTES {
            return Err("Snapshot exceeds the 2 MiB limit.".to_string());
        }
        let snapshot: Self = serde_json::from_str(raw)
            .map_err(|error| format!("Snapshot data is invalid: {error}"))?;
        snapshot.validate(generation, ticket)?;
        Ok(snapshot)
    }

    pub fn validate(&self, generation: u64, ticket: u64) -> Result<(), String> {
        if self.schema_version != UI_SNAPSHOT_SCHEMA_VERSION {
            return Err("Snapshot schema version is unsupported.".to_string());
        }
        if uuid::Uuid::parse_str(&self.snapshot_id).is_err() {
            return Err("Snapshot identity is invalid.".to_string());
        }
        if self.source_generation != generation || self.ticket != ticket {
            return Err("Snapshot belongs to a stale window generation or ticket.".to_string());
        }
        if !matches!(
            self.route.page.as_str(),
            "home" | "instances" | "browse" | "servers" | "skins" | "downloads"
        ) {
            return Err("Snapshot route is not supported for restoration.".to_string());
        }
        validate_page_state(&self.route)?;
        if self.route.instance_detail_id.is_some() && self.route.page != "instances" {
            return Err("Snapshot instance detail does not match its route.".to_string());
        }
        if self.route.instance_detail_id.is_some() != self.route.detail_tab.is_some() {
            return Err("Snapshot instance detail state is incomplete.".to_string());
        }
        if let Some(instance_id) = self.route.selected_instance_id.as_deref() {
            validate_snapshot_identifier(instance_id, "instance")?;
        }
        if let Some(instance_id) = self.route.instance_detail_id.as_deref() {
            validate_snapshot_identifier(instance_id, "instance detail")?;
        }
        if let Some(tab) = self.route.detail_tab.as_deref() {
            if !matches!(tab, "Content" | "Files" | "Worlds" | "Logs" | "Share") {
                return Err("Snapshot instance tab is unsupported.".to_string());
            }
        }
        if self.route.settings_open {
            if !matches!(
                self.route.settings_category.as_deref(),
                Some(
                    "Minecraft"
                        | "Java & Memory"
                        | "Downloads"
                        | "Storage"
                        | "Appearance"
                        | "Application Behavior"
                        | "Notifications"
                        | "Privacy & Security"
                        | "About"
                )
            ) {
                return Err("Snapshot settings category is unsupported.".to_string());
            }
        } else if self.route.settings_category.is_some() {
            return Err("Snapshot contains settings state while Settings is closed.".to_string());
        }
        if !valid_scroll_position(self.route.main_scroll_top)
            || !valid_scroll_position(self.route.settings_scroll_top)
        {
            return Err("Snapshot scroll position is invalid.".to_string());
        }
        if !(320..=16_384).contains(&self.window.width)
            || !(240..=16_384).contains(&self.window.height)
            || self.window.x.unsigned_abs() > 100_000
            || self.window.y.unsigned_abs() > 100_000
        {
            return Err("Snapshot window geometry is invalid.".to_string());
        }
        Ok(())
    }
}

fn validate_page_state(route: &UiRouteSnapshot) -> Result<(), String> {
    let Some(page_state) = route.page_state.as_ref() else {
        if route.settings_open
            || matches!(route.page.as_str(), "home" | "browse" | "skins")
            || route.page == "instances"
        {
            return Err("Snapshot is missing restorable page state.".to_string());
        }
        return Ok(());
    };
    let state = page_state
        .as_object()
        .ok_or_else(|| "Snapshot page state must be an object.".to_string())?;
    let allowed_keys = [
        "home",
        "browse",
        "browseInstanceId",
        "instances",
        "instanceDetail",
        "skins",
        "settingsSearch",
    ];
    if state
        .keys()
        .any(|key| !allowed_keys.contains(&key.as_str()))
    {
        return Err("Snapshot contains unsupported page state.".to_string());
    }
    let mut route_keys = match route.page.as_str() {
        "home" => vec!["home"],
        "instances" if route.instance_detail_id.is_none() => vec!["instances"],
        "browse" => vec!["browse", "browseInstanceId"],
        "skins" => vec!["skins"],
        "instances" if route.instance_detail_id.is_some() => vec!["instanceDetail"],
        "servers" | "downloads" => Vec::new(),
        _ => return Err("Snapshot page state route is unsupported.".to_string()),
    };
    if route.settings_open {
        route_keys.push("settingsSearch");
    }
    if state.keys().any(|key| !route_keys.contains(&key.as_str())) {
        return Err("Snapshot contains page state for a different route.".to_string());
    }

    match route.page.as_str() {
        "home" => {
            let home = required_object(state, "home")?;
            exact_state_keys(home, &["currentSlide"])?;
            let slide = home
                .get("currentSlide")
                .and_then(serde_json::Value::as_u64)
                .ok_or_else(|| "Snapshot home carousel state is invalid.".to_string())?;
            if slide > 10_000 {
                return Err("Snapshot home carousel state is out of range.".to_string());
            }
        }
        "instances" if route.instance_detail_id.is_none() => {
            let instances = required_object(state, "instances")?;
            exact_state_keys(
                instances,
                &[
                    "searchValue",
                    "groupSelection",
                    "sortField",
                    "sortDirection",
                    "filters",
                    "canHibernate",
                ],
            )?;
            validate_string_field(instances, "searchValue", 512)?;
            validate_string_field(instances, "groupSelection", 128)?;
            validate_enum_field(
                instances,
                "sortField",
                &[
                    "name",
                    "lastPlayed",
                    "createdAt",
                    "minecraftVersion",
                    "loader",
                ],
            )?;
            validate_enum_field(instances, "sortDirection", &["asc", "desc"])?;
            validate_bool_field(instances, "canHibernate")?;
            let filters = required_object(instances, "filters")?;
            exact_state_keys(filters, &["loader", "minecraftVersion", "status"])?;
            validate_nullable_string_field(filters, "loader", 32)?;
            validate_nullable_string_field(filters, "minecraftVersion", 64)?;
            validate_nullable_enum_field(filters, "status", &["installed", "not-installed"])?;
        }
        "instances" => {
            let detail = required_object(state, "instanceDetail")?;
            exact_state_keys(
                detail,
                &[
                    "instanceId",
                    "section",
                    "contentCategory",
                    "relativePath",
                    "fileSearch",
                    "canHibernate",
                ],
            )?;
            let instance_id = detail
                .get("instanceId")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| "Snapshot instance detail identity is invalid.".to_string())?;
            if Some(instance_id) != route.instance_detail_id.as_deref() {
                return Err("Snapshot instance detail state does not match its route.".to_string());
            }
            validate_enum_field(
                detail,
                "section",
                &["Content", "Files", "Worlds", "Logs", "Share"],
            )?;
            let section = detail.get("section").and_then(serde_json::Value::as_str);
            if section != route.detail_tab.as_deref() {
                return Err("Snapshot instance detail tab does not match its route.".to_string());
            }
            validate_enum_field(
                detail,
                "contentCategory",
                &["Mods", "Resource Packs", "Shaders", "Data Packs"],
            )?;
            validate_relative_path(detail)?;
            validate_string_field(detail, "fileSearch", 512)?;
            validate_bool_field(detail, "canHibernate")?;
        }
        "browse" => {
            let browse = required_object(state, "browse")?;
            exact_state_keys(
                browse,
                &[
                    "category",
                    "providerId",
                    "searchValue",
                    "gameVersion",
                    "loader",
                    "projectCategory",
                    "environment",
                    "sort",
                    "activeProject",
                    "view",
                    "canHibernate",
                ],
            )?;
            validate_enum_field(
                browse,
                "category",
                &[
                    "Modpacks",
                    "Mods",
                    "Resource Packs",
                    "Shaders",
                    "Data Packs",
                    "Worlds",
                ],
            )?;
            validate_enum_field(browse, "providerId", &["modrinth", "curseforge"])?;
            validate_string_field(browse, "searchValue", 512)?;
            validate_string_field(browse, "gameVersion", 64)?;
            validate_string_field(browse, "loader", 32)?;
            validate_string_field(browse, "projectCategory", 128)?;
            validate_enum_field(browse, "environment", &["any", "client", "server", "both"])?;
            validate_enum_field(
                browse,
                "sort",
                &["relevance", "downloads", "followers", "updated", "created"],
            )?;
            validate_enum_field(browse, "view", &["grid", "list"])?;
            validate_bool_field(browse, "canHibernate")?;
            validate_nullable_project(browse.get("activeProject"))?;
            if let Some(instance_id) = state.get("browseInstanceId") {
                if !instance_id.is_null() {
                    validate_json_identifier(instance_id, "browse instance")?;
                }
            }
        }
        "skins" => {
            let skins = required_object(state, "skins")?;
            let required_keys = [
                "tab",
                "view",
                "query",
                "savedExpanded",
                "defaultsExpanded",
                "canHibernate",
            ];
            let allowed_keys = [
                "tab",
                "view",
                "query",
                "savedExpanded",
                "defaultsExpanded",
                "canHibernate",
                "browse",
            ];
            if skins
                .keys()
                .any(|key| !allowed_keys.contains(&key.as_str()))
                || required_keys.iter().any(|key| !skins.contains_key(*key))
            {
                return Err("Snapshot page state fields are invalid.".to_string());
            }
            validate_enum_field(skins, "tab", &["my-skins", "capes", "browse"])?;
            validate_enum_field(skins, "view", &["grid", "list"])?;
            validate_string_field(skins, "query", 512)?;
            validate_bool_field(skins, "savedExpanded")?;
            validate_bool_field(skins, "defaultsExpanded")?;
            validate_bool_field(skins, "canHibernate")?;
            if let Some(browse) = skins.get("browse") {
                validate_mosaicary_browse_session(browse)?;
            }
        }
        "servers" | "downloads" => {}
        _ => return Err("Snapshot page state route is unsupported.".to_string()),
    }

    if route.settings_open {
        validate_string_field(state, "settingsSearch", 512)?;
    } else if state.contains_key("settingsSearch") {
        return Err("Snapshot contains Settings state while Settings is closed.".to_string());
    }

    Ok(())
}

fn required_object<'a>(
    state: &'a serde_json::Map<String, serde_json::Value>,
    field: &str,
) -> Result<&'a serde_json::Map<String, serde_json::Value>, String> {
    state
        .get(field)
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| format!("Snapshot {field} state is missing or invalid."))
}

fn exact_state_keys(
    state: &serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> Result<(), String> {
    if state.keys().any(|key| !keys.contains(&key.as_str()))
        || keys.iter().any(|key| !state.contains_key(*key))
    {
        return Err("Snapshot page state fields are invalid.".to_string());
    }
    Ok(())
}

fn validate_string_field(
    state: &serde_json::Map<String, serde_json::Value>,
    field: &str,
    max_length: usize,
) -> Result<(), String> {
    let value = state
        .get(field)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("Snapshot {field} value is invalid."))?;
    if value.len() > max_length {
        return Err(format!("Snapshot {field} value is too long."));
    }
    Ok(())
}

fn validate_relative_path(
    state: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let path = state
        .get("relativePath")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Snapshot relative path is invalid.".to_string())?;
    if path.len() > 512
        || path.starts_with('/')
        || path.starts_with('\\')
        || path.contains(':')
        || path
            .split(|character| character == '/' || character == '\\')
            .any(|component| component == "..")
    {
        return Err("Snapshot relative path is unsafe.".to_string());
    }
    Ok(())
}

fn validate_nullable_string_field(
    state: &serde_json::Map<String, serde_json::Value>,
    field: &str,
    max_length: usize,
) -> Result<(), String> {
    match state.get(field) {
        Some(serde_json::Value::Null) => Ok(()),
        Some(serde_json::Value::String(value)) if value.len() <= max_length => Ok(()),
        _ => Err(format!("Snapshot {field} value is invalid.")),
    }
}

fn validate_enum_field(
    state: &serde_json::Map<String, serde_json::Value>,
    field: &str,
    allowed: &[&str],
) -> Result<(), String> {
    if state
        .get(field)
        .and_then(serde_json::Value::as_str)
        .is_some_and(|value| allowed.contains(&value))
    {
        Ok(())
    } else {
        Err(format!("Snapshot {field} value is unsupported."))
    }
}

fn validate_nullable_enum_field(
    state: &serde_json::Map<String, serde_json::Value>,
    field: &str,
    allowed: &[&str],
) -> Result<(), String> {
    match state.get(field) {
        Some(serde_json::Value::Null) => Ok(()),
        Some(serde_json::Value::String(value)) if allowed.contains(&value.as_str()) => Ok(()),
        _ => Err(format!("Snapshot {field} value is unsupported.")),
    }
}

fn validate_bool_field(
    state: &serde_json::Map<String, serde_json::Value>,
    field: &str,
) -> Result<(), String> {
    if state
        .get(field)
        .and_then(serde_json::Value::as_bool)
        .is_some()
    {
        Ok(())
    } else {
        Err(format!("Snapshot {field} value is invalid."))
    }
}

fn validate_json_identifier(value: &serde_json::Value, field: &str) -> Result<(), String> {
    let identifier = value
        .as_str()
        .ok_or_else(|| format!("Snapshot {field} identity is invalid."))?;
    validate_snapshot_identifier(identifier, field)
}

fn validate_nullable_project(value: Option<&serde_json::Value>) -> Result<(), String> {
    match value {
        Some(serde_json::Value::Null) => Ok(()),
        Some(project) => {
            let project = project
                .as_object()
                .ok_or_else(|| "Snapshot selected project is invalid.".to_string())?;
            let project_id = project
                .get("id")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| "Snapshot selected project identity is invalid.".to_string())?;
            validate_snapshot_identifier(project_id, "selected project")?;
            validate_enum_field(project, "provider", &["modrinth", "curseforge"])?;
            validate_enum_field(
                project,
                "type",
                &[
                    "modpack",
                    "mod",
                    "resourcepack",
                    "shader",
                    "datapack",
                    "world",
                ],
            )
        }
        _ => Err("Snapshot selected project is invalid.".to_string()),
    }
}

fn validate_mosaicary_browse_session(value: &serde_json::Value) -> Result<(), String> {
    let browse = value
        .as_object()
        .ok_or_else(|| "Snapshot Skins Browse state is invalid.".to_string())?;
    exact_state_keys(
        browse,
        &[
            "query",
            "searchMode",
            "sort",
            "selectedTags",
            "page",
            "scrollTop",
            "selectedSkin",
            "canHibernate",
        ],
    )?;
    validate_string_field(browse, "query", 512)?;
    validate_enum_field(browse, "searchMode", &["skins", "player"])?;
    validate_enum_field(browse, "sort", &["popular", "today", "week", "newest"])?;

    let tags = browse
        .get("selectedTags")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Snapshot Skins Browse tags are invalid.".to_string())?;
    if tags.len() > 10
        || tags.iter().any(|tag| {
            tag.as_str()
                .is_none_or(|value| value.is_empty() || value.len() > 128)
        })
    {
        return Err("Snapshot Skins Browse tags are invalid.".to_string());
    }

    let page = browse
        .get("page")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| "Snapshot Skins Browse page is invalid.".to_string())?;
    if !(1..=1_000).contains(&page) {
        return Err("Snapshot Skins Browse page is out of range.".to_string());
    }
    let scroll_top = browse
        .get("scrollTop")
        .and_then(serde_json::Value::as_f64)
        .ok_or_else(|| "Snapshot Skins Browse scroll position is invalid.".to_string())?;
    if !valid_scroll_position(scroll_top) {
        return Err("Snapshot Skins Browse scroll position is out of range.".to_string());
    }
    validate_bool_field(browse, "canHibernate")?;
    validate_nullable_mosaicary_skin(browse.get("selectedSkin"))
}

fn validate_nullable_mosaicary_skin(value: Option<&serde_json::Value>) -> Result<(), String> {
    let Some(value) = value else {
        return Err("Snapshot selected skin is missing.".to_string());
    };
    if value.is_null() {
        return Ok(());
    }
    let skin = value
        .as_object()
        .ok_or_else(|| "Snapshot selected skin is invalid.".to_string())?;
    exact_state_keys(
        skin,
        &[
            "id",
            "name",
            "arms",
            "width",
            "height",
            "png",
            "preview",
            "front",
            "render",
            "page",
            "author",
            "publisher",
            "license",
            "tags",
            "likes",
            "downloads",
            "published",
            "found",
        ],
    )?;
    let id = skin
        .get("id")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Snapshot selected skin identity is invalid.".to_string())?;
    if id.len() != 12 || !id.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return Err("Snapshot selected skin identity is invalid.".to_string());
    }
    let name = skin
        .get("name")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Snapshot selected skin name is invalid.".to_string())?;
    if name.trim().is_empty() || name.len() > 512 {
        return Err("Snapshot selected skin name is invalid.".to_string());
    }
    validate_enum_field(skin, "arms", &["classic", "slim"])?;
    for field in ["width", "height"] {
        let dimension = skin
            .get(field)
            .and_then(serde_json::Value::as_f64)
            .ok_or_else(|| format!("Snapshot selected skin {field} is invalid."))?;
        if !dimension.is_finite() || !(1.0..=4_096.0).contains(&dimension) {
            return Err(format!("Snapshot selected skin {field} is out of range."));
        }
    }
    for field in ["png", "preview", "front", "render", "page"] {
        validate_mosaicary_url(skin.get(field), field)?;
    }
    validate_nullable_mosaicary_credit(skin.get("author"))?;
    validate_nullable_mosaicary_credit(skin.get("publisher"))?;
    validate_nullable_string_field(skin, "license", 256)?;
    validate_nullable_string_field(skin, "published", 64)?;
    validate_bool_field(skin, "found")?;

    let tags = skin
        .get("tags")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Snapshot selected skin tags are invalid.".to_string())?;
    if tags.len() > 128
        || tags.iter().any(|tag| {
            tag.as_str()
                .is_none_or(|value| value.is_empty() || value.len() > 128)
        })
    {
        return Err("Snapshot selected skin tags are invalid.".to_string());
    }
    validate_nullable_nonnegative_number(skin, "likes")?;
    validate_nullable_nonnegative_number(skin, "downloads")
}

fn validate_nullable_mosaicary_credit(value: Option<&serde_json::Value>) -> Result<(), String> {
    match value {
        Some(serde_json::Value::Null) => Ok(()),
        Some(value) => {
            let credit = value
                .as_object()
                .ok_or_else(|| "Snapshot selected skin credit is invalid.".to_string())?;
            exact_state_keys(credit, &["name", "url"])?;
            let name = credit
                .get("name")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| "Snapshot selected skin credit name is invalid.".to_string())?;
            if name.trim().is_empty() || name.len() > 128 {
                return Err("Snapshot selected skin credit name is invalid.".to_string());
            }
            validate_mosaicary_url(credit.get("url"), "credit")
        }
        None => Err("Snapshot selected skin credit is missing.".to_string()),
    }
}

fn validate_mosaicary_url(value: Option<&serde_json::Value>, field: &str) -> Result<(), String> {
    let url = value
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("Snapshot Mosaicary {field} URL is invalid."))?;
    if url.len() > 2_048
        || !url.starts_with("https://mosaicary.com/")
        || url.bytes().any(|byte| byte.is_ascii_control())
    {
        return Err(format!("Snapshot Mosaicary {field} URL is invalid."));
    }
    Ok(())
}

fn validate_nullable_nonnegative_number(
    state: &serde_json::Map<String, serde_json::Value>,
    field: &str,
) -> Result<(), String> {
    match state.get(field) {
        Some(serde_json::Value::Null) => Ok(()),
        Some(value) => {
            let number = value
                .as_f64()
                .ok_or_else(|| format!("Snapshot selected skin {field} is invalid."))?;
            if !number.is_finite() || number < 0.0 {
                return Err(format!("Snapshot selected skin {field} is invalid."));
            }
            Ok(())
        }
        None => Err(format!("Snapshot selected skin {field} is missing.")),
    }
}

fn validate_snapshot_identifier(value: &str, field: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(format!("Snapshot {field} identity is invalid."));
    }
    Ok(())
}

fn valid_scroll_position(value: f64) -> bool {
    value.is_finite() && (0.0..=MAX_UI_SCROLL_POSITION).contains(&value)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LifecyclePhase {
    Starting,
    Visible,
    Parked,
    Preparing,
    Destroying,
    Unloaded,
    Building,
    Hydrating,
    Quitting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HideReason {
    Visible,
    Manual,
    CloseButton,
    Minecraft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TeardownMode {
    Off,
    Retained,
    Shadow,
    Qualified,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LifecycleState {
    pub phase: LifecyclePhase,
    pub generation: u64,
    pub revision: u64,
    pub ticket: Option<u64>,
    pub desired_visible: bool,
    pub minimized: bool,
    pub hide_reason: HideReason,
    pub teardown_mode: TeardownMode,
    pub quitting: bool,
    pub active_session_ids: HashSet<String>,
}

impl LifecycleState {
    pub fn starting() -> Self {
        Self {
            phase: LifecyclePhase::Starting,
            generation: 1,
            revision: 0,
            ticket: None,
            desired_visible: true,
            minimized: false,
            hide_reason: HideReason::Visible,
            teardown_mode: TeardownMode::Off,
            quitting: false,
            active_session_ids: HashSet::new(),
        }
    }

    pub fn begin_prepare(&mut self, generation: u64, ticket: u64) -> bool {
        if self.quitting || self.desired_visible || generation != self.generation {
            return false;
        }
        if !matches!(self.phase, LifecyclePhase::Visible | LifecyclePhase::Parked) {
            return false;
        }
        self.phase = LifecyclePhase::Preparing;
        self.ticket = Some(ticket);
        self.revision = self.revision.saturating_add(1);
        true
    }

    pub fn ready(&self, generation: u64, ticket: u64) -> bool {
        !self.quitting
            && self.phase == LifecyclePhase::Preparing
            && self.generation == generation
            && self.ticket == Some(ticket)
    }

    pub fn open(&mut self, ticket: u64) {
        if self.quitting {
            return;
        }
        self.ticket = Some(ticket);
        self.desired_visible = true;
        self.minimized = false;
        self.revision = self.revision.saturating_add(1);
        if matches!(self.phase, LifecyclePhase::Preparing) {
            self.phase = LifecyclePhase::Parked;
        } else if matches!(
            self.phase,
            LifecyclePhase::Starting | LifecyclePhase::Visible | LifecyclePhase::Parked
        ) {
            self.phase = LifecyclePhase::Visible;
        }
    }

    pub fn hide(&mut self, reason: HideReason) -> bool {
        if self.quitting {
            return false;
        }
        self.phase = LifecyclePhase::Parked;
        self.desired_visible = false;
        self.minimized = false;
        self.hide_reason = reason;
        self.revision = self.revision.saturating_add(1);
        true
    }

    pub fn quit(&mut self) {
        self.quitting = true;
        self.desired_visible = false;
        self.minimized = false;
        self.phase = LifecyclePhase::Quitting;
        self.ticket = None;
        self.revision = self.revision.saturating_add(1);
    }

    pub fn set_minimized(&mut self, minimized: bool) -> bool {
        if self.quitting {
            return false;
        }
        if self.minimized == minimized {
            return false;
        }
        self.minimized = minimized;
        self.revision = self.revision.saturating_add(1);
        true
    }
}

impl Default for LifecycleState {
    fn default() -> Self {
        Self::starting()
    }
}

pub struct LifecycleManager {
    runtime: Mutex<LifecycleRuntime>,
}

struct LifecycleRuntime {
    state: LifecycleState,
    snapshot: Option<UiSessionSnapshot>,
    next_ticket: u64,
    pending_open: bool,
    last_restoration: Option<(u64, u64)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenDisposition {
    ShowExisting,
    WaitForDestroy,
    Recreate,
    Ignore,
}

impl LifecycleManager {
    pub fn new() -> Self {
        Self {
            runtime: Mutex::new(LifecycleRuntime {
                state: LifecycleState::starting(),
                snapshot: None,
                next_ticket: 1,
                pending_open: false,
                last_restoration: None,
            }),
        }
    }

    pub fn snapshot(&self) -> LifecycleState {
        self.runtime
            .lock()
            .map(|runtime| runtime.state.clone())
            .unwrap_or_else(|_| LifecycleState::starting())
    }

    #[cfg(test)]
    pub fn mark_visible(&self) -> Result<(), String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.quitting {
            return Err("Application is shutting down.".to_string());
        }
        runtime.state.phase = LifecyclePhase::Visible;
        runtime.state.desired_visible = true;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        Ok(())
    }

    pub fn configure_teardown_mode(&self, mode: TeardownMode) -> Result<(), String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if mode == TeardownMode::Off && runtime.state.phase == LifecyclePhase::Preparing {
            runtime.state.phase = LifecyclePhase::Parked;
            runtime.state.ticket = None;
            runtime.state.desired_visible = false;
            runtime.state.revision = runtime.state.revision.saturating_add(1);
            runtime.snapshot = None;
            runtime.pending_open = false;
        }
        runtime.state.teardown_mode = mode;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        Ok(())
    }

    pub fn begin_prepare(&self) -> Result<(u64, u64), String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.teardown_mode != TeardownMode::Qualified {
            return Err("WebView destruction is not qualified for this runtime.".to_string());
        }
        let generation = runtime.state.generation;
        let ticket = runtime.next_ticket;
        let Some(next_ticket) = ticket.checked_add(1) else {
            return Err("Lifecycle transition ticket space is exhausted.".to_string());
        };
        if !runtime.state.begin_prepare(generation, ticket) {
            return Err("Lifecycle is not eligible to prepare for hibernation.".to_string());
        }
        runtime.next_ticket = next_ticket;
        runtime.snapshot = None;
        runtime.pending_open = false;
        Ok((generation, ticket))
    }

    pub fn store_snapshot(&self, snapshot: UiSessionSnapshot) -> Result<(), String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        let generation = runtime.state.generation;
        let ticket = runtime.state.ticket.unwrap_or_default();
        if !runtime.state.ready(generation, ticket) || runtime.pending_open {
            return Err("Snapshot acknowledgement is stale.".to_string());
        }
        snapshot.validate(generation, ticket)?;
        runtime.snapshot = Some(snapshot);
        Ok(())
    }

    pub fn cancel_prepare(&self, generation: u64, ticket: u64) -> bool {
        let Ok(mut runtime) = self.runtime.lock() else {
            return false;
        };
        if !runtime.state.ready(generation, ticket) {
            return false;
        }
        runtime.state.phase = LifecyclePhase::Parked;
        runtime.state.ticket = None;
        runtime.state.desired_visible = false;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        runtime.snapshot = None;
        true
    }

    pub fn begin_operation(
        &self,
        operations: &OperationRegistry,
        record: OperationRecord,
    ) -> Result<(), String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.quitting
            || !matches!(
                runtime.state.phase,
                LifecyclePhase::Starting | LifecyclePhase::Visible | LifecyclePhase::Parked
            )
        {
            return Err("New operations are blocked during a lifecycle transition.".to_string());
        }
        if record.generation != runtime.state.generation {
            return Err("Operation belongs to a stale window generation.".to_string());
        }
        operations.begin(record)
    }

    pub fn commit_destruction(
        &self,
        generation: u64,
        ticket: u64,
        operations: &OperationRegistry,
    ) -> Result<bool, String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        let active_operations = operations.try_active_count()?;
        if !runtime.state.ready(generation, ticket)
            || runtime.pending_open
            || runtime.state.desired_visible
            || runtime.state.quitting
            || runtime.state.teardown_mode != TeardownMode::Qualified
            || active_operations != 0
        {
            return Ok(false);
        }
        let Some(snapshot) = runtime.snapshot.as_ref() else {
            return Ok(false);
        };
        snapshot.validate(generation, ticket)?;
        runtime.state.phase = LifecyclePhase::Destroying;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        Ok(true)
    }

    pub fn request_open(&self) -> OpenDisposition {
        let Ok(mut runtime) = self.runtime.lock() else {
            return OpenDisposition::Ignore;
        };
        if runtime.state.quitting {
            return OpenDisposition::Ignore;
        }
        let previous_phase = runtime.state.phase;
        if matches!(
            previous_phase,
            LifecyclePhase::Destroying | LifecyclePhase::Building | LifecyclePhase::Hydrating
        ) {
            runtime.state.desired_visible = true;
            runtime.state.minimized = false;
            runtime.state.revision = runtime.state.revision.saturating_add(1);
            runtime.pending_open = true;
            return OpenDisposition::WaitForDestroy;
        }
        let ticket = runtime.next_ticket;
        let Some(next_ticket) = ticket.checked_add(1) else {
            return OpenDisposition::Ignore;
        };
        runtime.next_ticket = next_ticket;
        runtime.state.open(ticket);
        match previous_phase {
            LifecyclePhase::Preparing => {
                runtime.snapshot = None;
                runtime.pending_open = false;
                OpenDisposition::ShowExisting
            }
            LifecyclePhase::Unloaded => {
                runtime.pending_open = true;
                OpenDisposition::Recreate
            }
            LifecyclePhase::Starting | LifecyclePhase::Visible | LifecyclePhase::Parked => {
                runtime.pending_open = false;
                OpenDisposition::ShowExisting
            }
            LifecyclePhase::Destroying | LifecyclePhase::Building | LifecyclePhase::Hydrating => {
                unreachable!("transition phases are handled before allocating an Open ticket")
            }
            LifecyclePhase::Quitting => OpenDisposition::Ignore,
        }
    }

    pub fn confirm_destroyed(&self, generation: u64, ticket: u64) -> Result<bool, String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.phase != LifecyclePhase::Destroying
            || runtime.state.generation != generation
            || runtime.state.ticket != Some(ticket)
        {
            return Ok(false);
        }
        runtime.state.phase = LifecyclePhase::Unloaded;
        runtime.state.desired_visible = runtime.pending_open;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        Ok(runtime.pending_open)
    }

    pub fn abort_destruction(&self, generation: u64, ticket: u64) -> bool {
        let Ok(mut runtime) = self.runtime.lock() else {
            return false;
        };
        if runtime.state.phase != LifecyclePhase::Destroying
            || runtime.state.generation != generation
            || runtime.state.ticket != Some(ticket)
        {
            return false;
        }
        runtime.state.phase = if runtime.pending_open {
            LifecyclePhase::Visible
        } else {
            LifecyclePhase::Parked
        };
        runtime.state.desired_visible = runtime.pending_open;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        runtime.snapshot = None;
        runtime.pending_open = false;
        true
    }

    pub fn begin_recreation(&self) -> Result<Option<(u64, u64)>, String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.quitting {
            return Ok(None);
        }
        if runtime.state.phase != LifecyclePhase::Unloaded
            || !runtime.pending_open
            || runtime.snapshot.is_none()
        {
            return Ok(None);
        }
        let generation = runtime
            .state
            .generation
            .checked_add(1)
            .ok_or_else(|| "Window generation space is exhausted.".to_string())?;
        let ticket = runtime.next_ticket;
        runtime.next_ticket = ticket
            .checked_add(1)
            .ok_or_else(|| "Lifecycle transition ticket space is exhausted.".to_string())?;
        runtime.state.generation = generation;
        runtime.state.ticket = Some(ticket);
        runtime.state.phase = LifecyclePhase::Building;
        runtime.state.desired_visible = true;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        runtime.pending_open = false;
        Ok(Some((generation, ticket)))
    }

    pub fn restoration_bootstrap(&self) -> Result<Option<(u64, u64, UiSessionSnapshot)>, String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.quitting
            || !matches!(
                runtime.state.phase,
                LifecyclePhase::Building | LifecyclePhase::Hydrating
            )
        {
            return Ok(None);
        }
        let snapshot = runtime
            .snapshot
            .clone()
            .ok_or_else(|| "Committed hibernation snapshot is missing.".to_string())?;
        if runtime.state.phase == LifecyclePhase::Building {
            runtime.state.phase = LifecyclePhase::Hydrating;
            runtime.state.revision = runtime.state.revision.saturating_add(1);
        }
        Ok(Some((
            runtime.state.generation,
            runtime.state.ticket.unwrap_or_default(),
            snapshot,
        )))
    }

    pub fn complete_restoration(&self, generation: u64, ticket: u64) -> Result<bool, String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.phase == LifecyclePhase::Visible
            && runtime.state.generation == generation
            && runtime.state.ticket == Some(ticket)
            && runtime.last_restoration == Some((generation, ticket))
        {
            return Ok(true);
        }
        if runtime.state.quitting
            || runtime.state.phase != LifecyclePhase::Hydrating
            || runtime.state.generation != generation
            || runtime.state.ticket != Some(ticket)
        {
            return Ok(false);
        }
        runtime.state.phase = LifecyclePhase::Visible;
        runtime.state.desired_visible = true;
        runtime.state.revision = runtime.state.revision.saturating_add(1);
        runtime.snapshot = None;
        runtime.pending_open = false;
        runtime.last_restoration = Some((generation, ticket));
        Ok(true)
    }

    pub fn fail_restoration(&self, generation: u64, ticket: u64) -> Result<(), String> {
        let mut runtime = self
            .runtime
            .lock()
            .map_err(|_| "Lifecycle coordinator is unavailable.".to_string())?;
        if runtime.state.generation == generation
            && runtime.state.ticket == Some(ticket)
            && matches!(
                runtime.state.phase,
                LifecyclePhase::Building | LifecyclePhase::Hydrating
            )
        {
            runtime.state.phase = LifecyclePhase::Unloaded;
            runtime.state.desired_visible = false;
            runtime.state.revision = runtime.state.revision.saturating_add(1);
            runtime.pending_open = false;
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn committed_snapshot(&self) -> Option<UiSessionSnapshot> {
        self.runtime
            .lock()
            .ok()
            .and_then(|runtime| runtime.snapshot.clone())
    }

    pub fn should_keep_process_alive(&self) -> bool {
        self.runtime.lock().map_or(false, |runtime| {
            !runtime.state.quitting
                && matches!(
                    runtime.state.phase,
                    LifecyclePhase::Destroying
                        | LifecyclePhase::Unloaded
                        | LifecyclePhase::Building
                        | LifecyclePhase::Hydrating
                )
        })
    }

    pub fn hide(&self, reason: HideReason) -> Option<LifecycleState> {
        let mut runtime = self.runtime.lock().ok()?;
        runtime.state.hide(reason).then(|| runtime.state.clone())
    }

    pub fn quit(&self) -> Option<LifecycleState> {
        let mut runtime = self.runtime.lock().ok()?;
        runtime.state.quit();
        runtime.snapshot = None;
        runtime.pending_open = false;
        Some(runtime.state.clone())
    }

    pub fn set_minimized(&self, minimized: bool) -> Option<LifecycleState> {
        let mut runtime = self.runtime.lock().ok()?;
        runtime
            .state
            .set_minimized(minimized)
            .then(|| runtime.state.clone())
    }
}

impl Default for LifecycleManager {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home_snapshot() -> UiSessionSnapshot {
        UiSessionSnapshot {
            schema_version: 1,
            snapshot_id: "123e4567-e89b-12d3-a456-426614174000".to_string(),
            source_generation: 4,
            ticket: 9,
            route: UiRouteSnapshot {
                page: "home".to_string(),
                selected_instance_id: Some("instance-1".to_string()),
                instance_detail_id: None,
                detail_tab: None,
                settings_open: false,
                settings_category: None,
                main_scroll_top: 480.0,
                settings_scroll_top: 0.0,
                page_state: Some(serde_json::json!({ "home": { "currentSlide": 0 } })),
            },
            window: UiWindowSnapshot {
                x: 40,
                y: 30,
                width: 1280,
                height: 720,
                maximized: true,
                fullscreen: false,
            },
        }
    }

    fn hibernation_manager() -> LifecycleManager {
        let manager = LifecycleManager::new();
        manager
            .configure_teardown_mode(TeardownMode::Qualified)
            .unwrap();
        manager
    }

    #[test]
    fn unqualified_lifecycle_never_enters_hibernation_preparation() {
        let manager = LifecycleManager::new();
        manager.mark_visible().unwrap();
        manager.hide(HideReason::CloseButton).unwrap();
        assert!(manager.begin_prepare().is_err());
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Parked);
    }

    #[test]
    fn hibernation_preparation_is_rejected_while_the_main_window_is_visible() {
        let manager = hibernation_manager();
        manager.mark_visible().unwrap();

        assert!(manager.begin_prepare().is_err());
    }

    #[test]
    fn disabling_hibernation_cancels_uncommitted_preparation_and_blocks_new_preparation() {
        let manager = hibernation_manager();
        manager.mark_visible().unwrap();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();

        manager.configure_teardown_mode(TeardownMode::Off).unwrap();

        let state = manager.snapshot();
        assert_eq!(state.phase, LifecyclePhase::Parked);
        assert_eq!(state.ticket, None);
        assert!(!manager.cancel_prepare(generation, ticket));
        assert!(manager.begin_prepare().is_err());
    }

    #[test]
    fn ui_snapshot_accepts_stateless_routes_and_rejects_unsupported_routes() {
        let snapshot = home_snapshot();
        assert!(snapshot.validate(4, 9).is_ok());
        assert!(snapshot.validate(5, 9).is_err());
        assert!(snapshot.validate(4, 10).is_err());

        for page in ["servers", "downloads"] {
            let mut supported = home_snapshot();
            supported.route.page = page.to_string();
            supported.route.page_state = None;
            assert!(supported.validate(4, 9).is_ok());
        }

        let mut browse = home_snapshot();
        browse.route.page = "browse".to_string();
        browse.route.page_state = Some(serde_json::json!({
            "browseInstanceId": null,
            "browse": {
                "category": "Mods",
                "providerId": "modrinth",
                "searchValue": "fabric",
                "gameVersion": "",
                "loader": "Any",
                "projectCategory": "",
                "environment": "any",
                "sort": "downloads",
                "activeProject": null,
                "view": "grid",
                "canHibernate": true
            }
        }));
        assert!(browse.validate(4, 9).is_ok());

        let mut skins = home_snapshot();
        skins.route.page = "skins".to_string();
        skins.route.page_state = Some(serde_json::json!({
            "skins": {
                "tab": "my-skins",
                "view": "grid",
                "query": "",
                "savedExpanded": true,
                "defaultsExpanded": true,
                "canHibernate": true,
                "browse": {
                    "query": "creeper",
                    "searchMode": "skins",
                    "sort": "popular",
                    "selectedTags": ["green"],
                    "page": 2,
                    "scrollTop": 840.0,
                    "selectedSkin": {
                        "id": "ABCDEFGHIJKL",
                        "name": "Creeper",
                        "arms": "classic",
                        "width": 64,
                        "height": 64,
                        "png": "https://mosaicary.com/skins/ABCDEFGHIJKL.png",
                        "preview": "https://mosaicary.com/skins/ABCDEFGHIJKL-preview.webp",
                        "front": "https://mosaicary.com/skins/ABCDEFGHIJKL-front.webp",
                        "render": "https://mosaicary.com/skins/ABCDEFGHIJKL-render.webp",
                        "page": "https://mosaicary.com/skins/ABCDEFGHIJKL",
                        "author": {
                            "name": "Creator",
                            "url": "https://mosaicary.com/skins/ABCDEFGHIJKL"
                        },
                        "publisher": null,
                        "license": null,
                        "tags": ["green"],
                        "likes": 12,
                        "downloads": null,
                        "published": null,
                        "found": false
                    },
                    "canHibernate": true
                }
            }
        }));
        assert!(skins.validate(4, 9).is_ok());
        let mut legacy_skins = skins.clone();
        legacy_skins.route.page_state.as_mut().unwrap()["skins"]
            .as_object_mut()
            .unwrap()
            .remove("browse");
        assert!(legacy_skins.validate(4, 9).is_ok());
        let mut invalid_skin_url = skins.clone();
        invalid_skin_url.route.page_state.as_mut().unwrap()["skins"]["browse"]["selectedSkin"]
            ["png"] = serde_json::Value::String("https://mosaicary.com.evil/skin.png".to_string());
        assert!(invalid_skin_url.validate(4, 9).is_err());
        skins.route.page_state.as_mut().unwrap()["skins"]["browse"]["sort"] =
            serde_json::Value::String("unknown".to_string());
        assert!(skins.validate(4, 9).is_err());

        let mut detail = home_snapshot();
        detail.route.page = "instances".to_string();
        detail.route.instance_detail_id = Some("instance-1".to_string());
        detail.route.detail_tab = Some("Files".to_string());
        detail.route.page_state = Some(serde_json::json!({
            "instanceDetail": {
                "instanceId": "instance-1",
                "section": "Files",
                "contentCategory": "Mods",
                "relativePath": "mods",
                "fileSearch": "",
                "canHibernate": true
            }
        }));
        assert!(detail.validate(4, 9).is_ok(), "{:?}", detail.validate(4, 9));
        detail.route.page_state.as_mut().unwrap()["instanceDetail"]["relativePath"] =
            serde_json::Value::String("../outside".to_string());
        assert!(detail.validate(4, 9).is_err());

        let mut settings = home_snapshot();
        settings.route.settings_open = true;
        settings.route.settings_category = Some("Application Behavior".to_string());
        settings.route.settings_scroll_top = 250.0;
        settings.route.page_state.as_mut().unwrap()["settingsSearch"] =
            serde_json::Value::String("hibernation".to_string());
        assert!(settings.validate(4, 9).is_ok());

        let mut unsupported = home_snapshot();
        unsupported.route.page = "unknown".to_string();
        assert!(unsupported.validate(4, 9).is_err());

        let mut invalid_page_state = home_snapshot();
        invalid_page_state.route.page_state = Some(serde_json::json!("not-an-object"));
        assert!(invalid_page_state.validate(4, 9).is_err());
    }

    #[test]
    fn ui_snapshot_rejects_invalid_identifiers_and_scroll_ranges() {
        let mut invalid_id = home_snapshot();
        invalid_id.snapshot_id = "not-a-uuid".to_string();
        assert!(invalid_id.validate(4, 9).is_err());

        let mut invalid_scroll = home_snapshot();
        invalid_scroll.route.main_scroll_top = f64::INFINITY;
        assert!(invalid_scroll.validate(4, 9).is_err());
    }

    #[test]
    fn destruction_requires_a_committed_snapshot_and_zero_active_operations() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.mark_visible().unwrap();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();

        assert!(!manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());
        manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Destroying);
    }

    #[test]
    fn opening_during_preparation_invalidates_the_old_snapshot_ticket() {
        let manager = hibernation_manager();
        manager.mark_visible().unwrap();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();
        assert_eq!(manager.request_open(), OpenDisposition::ShowExisting);

        assert!(manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .is_err());
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Parked);
        assert!(manager.snapshot().desired_visible);
    }

    #[test]
    fn open_during_destruction_is_coalesced_into_one_restoration() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());

        assert_eq!(manager.request_open(), OpenDisposition::WaitForDestroy);
        assert!(manager.confirm_destroyed(generation, ticket).unwrap());
        assert!(manager.begin_recreation().unwrap().is_some());
        assert!(manager.begin_recreation().unwrap().is_none());
    }

    #[test]
    fn restoration_bootstrap_is_repeatable_and_releases_snapshot_only_on_success() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (source_generation, source_ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(source_generation, source_ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(source_generation, source_ticket, &operations)
            .unwrap());
        assert_eq!(manager.request_open(), OpenDisposition::WaitForDestroy);
        assert!(manager
            .confirm_destroyed(source_generation, source_ticket)
            .unwrap());
        let (generation, ticket) = manager.begin_recreation().unwrap().unwrap();

        let first = manager.restoration_bootstrap().unwrap().unwrap();
        let second = manager.restoration_bootstrap().unwrap().unwrap();
        assert_eq!(first, second);
        assert_eq!(first.0, generation);
        assert_eq!(first.1, ticket);
        assert!(manager.committed_snapshot().is_some());
        assert!(manager.complete_restoration(generation, ticket).unwrap());
        assert!(manager.committed_snapshot().is_none());
    }

    #[test]
    fn failed_restoration_retains_snapshot_for_a_later_open_attempt() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (source_generation, source_ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(source_generation, source_ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(source_generation, source_ticket, &operations)
            .unwrap());
        assert_eq!(manager.request_open(), OpenDisposition::WaitForDestroy);
        assert!(manager
            .confirm_destroyed(source_generation, source_ticket)
            .unwrap());
        let (generation, ticket) = manager.begin_recreation().unwrap().unwrap();
        manager.restoration_bootstrap().unwrap().unwrap();
        manager.fail_restoration(generation, ticket).unwrap();

        assert!(manager.committed_snapshot().is_some());
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Unloaded);
        assert_eq!(manager.request_open(), OpenDisposition::Recreate);
        assert!(manager.begin_recreation().unwrap().is_some());
    }

    #[test]
    fn preparation_can_be_aborted_without_destroying_the_retained_window() {
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .unwrap();

        assert!(manager.cancel_prepare(generation, ticket));
        assert!(!manager.cancel_prepare(generation, ticket));
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Parked);
        assert!(manager.committed_snapshot().is_none());
    }

    #[test]
    fn failed_native_destroy_returns_to_hidden_retained_state() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());

        assert!(manager.abort_destruction(generation, ticket));
        assert!(!manager.abort_destruction(generation, ticket));
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Parked);
        assert!(manager.committed_snapshot().is_none());
        assert!(!manager.confirm_destroyed(generation, ticket).unwrap());
    }

    #[test]
    fn open_intent_survives_a_failed_destroy_and_returns_to_the_retained_window() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());
        assert_eq!(manager.request_open(), OpenDisposition::WaitForDestroy);

        assert!(manager.abort_destruction(generation, ticket));
        assert_eq!(manager.snapshot().phase, LifecyclePhase::Visible);
        assert!(manager.snapshot().desired_visible);
    }

    #[test]
    fn successful_restoration_acknowledgement_is_idempotent_for_strict_mode_effects() {
        let operations = OperationRegistry::default();
        let manager = hibernation_manager();
        manager.hide(HideReason::CloseButton).unwrap();
        let (source_generation, source_ticket) = manager.begin_prepare().unwrap();
        manager
            .store_snapshot(home_snapshot_for(source_generation, source_ticket))
            .unwrap();
        assert!(manager
            .commit_destruction(source_generation, source_ticket, &operations)
            .unwrap());
        assert_eq!(manager.request_open(), OpenDisposition::WaitForDestroy);
        assert!(manager
            .confirm_destroyed(source_generation, source_ticket)
            .unwrap());
        let (generation, ticket) = manager.begin_recreation().unwrap().unwrap();
        manager.restoration_bootstrap().unwrap().unwrap();

        assert!(manager.complete_restoration(generation, ticket).unwrap());
        assert!(manager.complete_restoration(generation, ticket).unwrap());
    }

    #[test]
    fn operation_registry_blocks_new_work_during_preparation_and_destruction() {
        use crate::gameplay::operations::{OperationRecord, OperationRegistry};

        let manager = hibernation_manager();
        let operations = OperationRegistry::default();
        manager
            .begin_operation(
                &operations,
                OperationRecord {
                    operation_id: "download-1".to_string(),
                    owner_id: "react".to_string(),
                    kind: "download".to_string(),
                    instance_id: Some("instance-1".to_string()),
                    session_id: None,
                    generation: 1,
                    released: false,
                },
            )
            .unwrap();
        manager.hide(HideReason::CloseButton).unwrap();
        let (generation, ticket) = manager.begin_prepare().unwrap();
        assert!(manager
            .begin_operation(
                &operations,
                OperationRecord {
                    operation_id: "download-2".to_string(),
                    owner_id: "react".to_string(),
                    kind: "download".to_string(),
                    instance_id: Some("instance-1".to_string()),
                    session_id: None,
                    generation,
                    released: false,
                },
            )
            .is_err());
        manager
            .store_snapshot(home_snapshot_for(generation, ticket))
            .unwrap();
        assert!(!manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());
        assert!(operations.end("download-1", 1));
        assert!(manager
            .commit_destruction(generation, ticket, &operations)
            .unwrap());
    }

    fn home_snapshot_for(generation: u64, ticket: u64) -> UiSessionSnapshot {
        let mut snapshot = home_snapshot();
        snapshot.source_generation = generation;
        snapshot.ticket = ticket;
        snapshot
    }

    #[test]
    fn stale_ticket_cannot_commit_destruction() {
        let mut state = LifecycleState::starting();
        state.generation = 7;
        state.hide(HideReason::CloseButton);
        state.begin_prepare(7, 11);
        assert!(!state.ready(7, 10));
        assert!(state.ready(7, 11));
    }

    #[test]
    fn open_before_commit_cancels_preparation() {
        let mut state = LifecycleState::starting();
        state.generation = 9;
        state.hide(HideReason::CloseButton);
        state.begin_prepare(9, 20);
        state.open(10);
        assert_eq!(state.phase, LifecyclePhase::Parked);
        assert_eq!(state.ticket, Some(10));
    }

    #[test]
    fn explicit_quit_is_terminal_and_bypasses_teardown() {
        let mut state = LifecycleState::starting();
        state.generation = 12;
        state.hide(HideReason::CloseButton);
        state.begin_prepare(12, 30);
        state.quit();
        assert_eq!(state.phase, LifecyclePhase::Quitting);
        assert!(state.quitting);
    }
}
