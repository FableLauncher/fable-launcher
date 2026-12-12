// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;

const MAX_NOTIFICATIONS: usize = 200;
const MAX_DEDUPE_KEYS: usize = 500;
const NOTIFICATION_TRANSLATION_KEYS: &[&str] = &[
    "events.instanceCreated.title",
    "events.instanceCreated.message",
    "events.instanceImported.title",
    "events.instanceImported.message",
    "events.instanceRepaired.title",
    "events.instanceRepaired.message",
    "events.instanceExported.title",
    "events.instanceExported.message",
    "events.installationCompleted.title",
    "events.installationCompleted.message",
    "events.installationFailed.title",
    "events.installationFailed.forInstance",
    "events.installationFailed.generic",
    "events.downloadCancelled.title",
    "events.downloadCancelled.forInstance",
    "events.downloadCancelled.generic",
    "events.contentInstalled.title",
    "events.contentInstalled.message",
    "events.contentInstallFailed.title",
    "events.contentInstallFailed.inInstance",
    "events.contentInstallFailed.generic",
    "events.updateAvailable.title",
    "events.updateAvailable.message",
    "events.contentUpdated.title",
    "events.contentUpdated.message",
    "events.updateFailed.title",
    "events.updateFailed.message",
    "events.updatesCompleted.title",
    "events.updatesCompleted.partialTitle",
    "events.updatesCompleted.message",
    "events.launchFailed.title",
    "events.launchFailed.java",
    "events.launchFailed.generic",
    "events.launchFailed.details",
    "events.downloadFailed.title",
    "events.downloadFailed.modrinth",
    "events.downloadFailed.minecraft",
];
static NOTIFICATION_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LauncherNotification {
    pub id: String,
    #[serde(rename = "type")]
    pub notification_type: String,
    pub title: String,
    pub message: String,
    pub timestamp: u64,
    pub read: bool,
    pub severity: String,
    pub instance_id: Option<String>,
    pub instance_name: Option<String>,
    pub content_id: Option<String>,
    pub action: Option<NotificationAction>,
    pub dedupe_key: Option<String>,
    pub persistent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_translation: Option<NotificationTranslation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_translation: Option<NotificationTranslation>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationInput {
    #[serde(rename = "type")]
    pub notification_type: String,
    pub title: String,
    pub message: String,
    pub severity: String,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub instance_name: Option<String>,
    #[serde(default)]
    pub content_id: Option<String>,
    #[serde(default)]
    pub action: Option<NotificationAction>,
    #[serde(default)]
    pub dedupe_key: Option<String>,
    #[serde(default = "default_persistent")]
    pub persistent: bool,
    #[serde(default)]
    pub title_translation: Option<NotificationTranslation>,
    #[serde(default)]
    pub message_translation: Option<NotificationTranslation>,
}

fn default_persistent() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTranslation {
    pub key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationAction {
    pub label: String,
    pub destination: NotificationDestination,
    #[serde(default)]
    pub instance_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NotificationDestination {
    Downloads,
    InstanceDetails,
}

fn validate_input(input: &NotificationInput) -> Result<(), String> {
    const TYPES: &[&str] = &[
        "download_failed",
        "download_cancelled",
        "installation_completed",
        "installation_failed",
        "update_available",
        "content_updated",
        "update_failed",
        "updates_completed",
        "instance_created",
        "instance_repaired",
        "instance_imported",
        "instance_exported",
        "launch_failed",
        "launcher_notice",
    ];
    if !TYPES.contains(&input.notification_type.as_str()) {
        return Err("Notification type is not supported.".to_string());
    }
    if !["success", "info", "warning", "error"].contains(&input.severity.as_str()) {
        return Err("Notification severity is not supported.".to_string());
    }
    if input.title.trim().is_empty() || input.title.chars().count() > 120 {
        return Err("Notification title is invalid.".to_string());
    }
    if input.message.trim().is_empty() || input.message.chars().count() > 500 {
        return Err("Notification message is invalid.".to_string());
    }
    if input
        .instance_id
        .as_ref()
        .is_some_and(|value| value.len() > 128)
        || input
            .instance_name
            .as_ref()
            .is_some_and(|value| value.chars().count() > 128)
        || input
            .content_id
            .as_ref()
            .is_some_and(|value| value.len() > 256)
        || input
            .dedupe_key
            .as_ref()
            .is_some_and(|value| value.len() > 512)
    {
        return Err("Notification metadata is too long.".to_string());
    }
    for translation in [&input.title_translation, &input.message_translation]
        .into_iter()
        .flatten()
    {
        if !NOTIFICATION_TRANSLATION_KEYS.contains(&translation.key.as_str()) {
            return Err("Notification translation key is invalid.".to_string());
        }
        if translation.params.len() > 16 {
            return Err("Notification translation parameters are invalid.".to_string());
        }
        for (key, value) in &translation.params {
            if key.is_empty()
                || key.len() > 64
                || !key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                || ![
                    "instanceName",
                    "contentName",
                    "version",
                    "updated",
                    "failed",
                    "details",
                ]
                .contains(&key.as_str())
                || match value {
                    Value::String(value) => value.chars().count() > 512,
                    Value::Number(_) => false,
                    _ => true,
                }
            {
                return Err("Notification translation parameters are invalid.".to_string());
            }
        }
    }
    if let Some(action) = &input.action {
        if action.label.trim().is_empty() || action.label.chars().count() > 48 {
            return Err("Notification action is invalid.".to_string());
        }
        if action.destination == NotificationDestination::InstanceDetails
            && action.instance_id.as_deref().unwrap_or_default().is_empty()
        {
            return Err(
                "Instance notification actions require an instance identifier.".to_string(),
            );
        }
    }
    Ok(())
}

fn notification_from_input(input: NotificationInput, timestamp: u64) -> LauncherNotification {
    LauncherNotification {
        id: uuid::Uuid::new_v4().to_string(),
        notification_type: input.notification_type,
        title: input.title.trim().to_string(),
        message: input.message.trim().to_string(),
        timestamp,
        read: false,
        severity: input.severity,
        instance_id: input.instance_id,
        instance_name: input.instance_name,
        content_id: input.content_id,
        action: input.action,
        dedupe_key: input.dedupe_key,
        persistent: input.persistent,
        title_translation: input.title_translation,
        message_translation: input.message_translation,
    }
}

fn insert_notification(
    notifications: &mut Vec<LauncherNotification>,
    notification: LauncherNotification,
) -> bool {
    if notification.dedupe_key.as_ref().is_some_and(|key| {
        notifications
            .iter()
            .any(|existing| existing.dedupe_key.as_ref() == Some(key))
    }) {
        return false;
    }
    notifications.push(notification);
    trim_notifications(notifications);
    true
}

fn remember_dedupe_key(keys: &mut Vec<String>, key: Option<&str>) -> bool {
    let Some(key) = key else {
        return true;
    };
    if keys.iter().any(|known| known == key) {
        return false;
    }
    keys.push(key.to_string());
    if keys.len() > MAX_DEDUPE_KEYS {
        keys.drain(0..keys.len() - MAX_DEDUPE_KEYS);
    }
    true
}

fn trim_notifications(notifications: &mut Vec<LauncherNotification>) {
    while notifications.len() > MAX_NOTIFICATIONS {
        let oldest_read = notifications
            .iter()
            .enumerate()
            .filter(|(_, notification)| notification.read)
            .min_by_key(|(_, notification)| notification.timestamp)
            .map(|(index, _)| index);
        let oldest = notifications
            .iter()
            .enumerate()
            .min_by_key(|(_, notification)| notification.timestamp)
            .map(|(index, _)| index);
        if let Some(index) = oldest_read.or(oldest) {
            notifications.remove(index);
        } else {
            break;
        }
    }
}

fn sorted_notifications(mut notifications: Vec<LauncherNotification>) -> Vec<LauncherNotification> {
    notifications.sort_by(|left, right| right.timestamp.cmp(&left.timestamp));
    notifications
}

fn now_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[tauri::command]
pub fn get_notifications(app: AppHandle) -> Result<Vec<LauncherNotification>, String> {
    let _guard = NOTIFICATION_LOCK
        .lock()
        .map_err(|_| "Notification store is unavailable.".to_string())?;
    let config = crate::settings::read_launcher_config(&app)?;
    Ok(sorted_notifications(config.notifications))
}

#[tauri::command]
pub fn create_notification(
    app: AppHandle,
    input: NotificationInput,
) -> Result<Option<LauncherNotification>, String> {
    validate_input(&input)?;
    let _guard = NOTIFICATION_LOCK
        .lock()
        .map_err(|_| "Notification store is unavailable.".to_string())?;
    let mut config = crate::settings::read_launcher_config(&app)?;
    let notification = notification_from_input(input, now_timestamp());
    if !remember_dedupe_key(
        &mut config.notification_dedupe_keys,
        notification.dedupe_key.as_deref(),
    ) {
        return Ok(None);
    }
    if !insert_notification(&mut config.notifications, notification.clone()) {
        return Ok(None);
    }
    crate::settings::write_launcher_config(&app, &config)?;
    Ok(Some(notification))
}

#[tauri::command]
pub fn mark_notification_read(
    app: AppHandle,
    notification_id: String,
) -> Result<Vec<LauncherNotification>, String> {
    mutate_notifications(&app, |notifications| {
        if let Some(notification) = notifications
            .iter_mut()
            .find(|item| item.id == notification_id)
        {
            notification.read = true;
        }
    })
}

#[tauri::command]
pub fn mark_all_notifications_read(app: AppHandle) -> Result<Vec<LauncherNotification>, String> {
    mutate_notifications(&app, |notifications| {
        for notification in notifications {
            notification.read = true;
        }
    })
}

#[tauri::command]
pub fn dismiss_notification(
    app: AppHandle,
    notification_id: String,
) -> Result<Vec<LauncherNotification>, String> {
    mutate_notifications(&app, |notifications| {
        notifications.retain(|item| item.id != notification_id);
    })
}

#[tauri::command]
pub fn clear_notifications(app: AppHandle) -> Result<Vec<LauncherNotification>, String> {
    mutate_notifications(&app, Vec::clear)
}

fn mutate_notifications(
    app: &AppHandle,
    mutation: impl FnOnce(&mut Vec<LauncherNotification>),
) -> Result<Vec<LauncherNotification>, String> {
    let _guard = NOTIFICATION_LOCK
        .lock()
        .map_err(|_| "Notification store is unavailable.".to_string())?;
    let mut config = crate::settings::read_launcher_config(app)?;
    mutation(&mut config.notifications);
    crate::settings::write_launcher_config(app, &config)?;
    Ok(sorted_notifications(config.notifications))
}

#[cfg(test)]
mod tests {
    use super::{
        insert_notification, notification_from_input, remember_dedupe_key, trim_notifications,
        validate_input, LauncherNotification, NotificationAction, NotificationDestination,
        NotificationInput, NotificationTranslation, MAX_DEDUPE_KEYS, MAX_NOTIFICATIONS,
    };
    use std::collections::BTreeMap;

    fn input(dedupe_key: Option<&str>) -> NotificationInput {
        NotificationInput {
            notification_type: "update_available".to_string(),
            title: "Update available".to_string(),
            message: "Sodium has an update available: v2".to_string(),
            severity: "info".to_string(),
            instance_id: Some("instance-1".to_string()),
            instance_name: Some("Survival Plus".to_string()),
            content_id: Some("project-1".to_string()),
            action: Some(NotificationAction {
                label: "View".to_string(),
                destination: NotificationDestination::InstanceDetails,
                instance_id: Some("instance-1".to_string()),
            }),
            dedupe_key: dedupe_key.map(str::to_string),
            persistent: true,
            title_translation: None,
            message_translation: None,
        }
    }

    fn notification(timestamp: u64, read: bool) -> LauncherNotification {
        let mut item = notification_from_input(input(None), timestamp);
        item.read = read;
        item
    }

    #[test]
    fn new_notifications_persist_required_fields_and_instance_context() {
        let item = notification_from_input(input(Some("update:instance-1:project-1:v2")), 50);
        let value = serde_json::to_value(&item).unwrap();
        assert_eq!(value["type"], "update_available");
        assert_eq!(value["timestamp"], 50);
        assert_eq!(value["read"], false);
        assert_eq!(value["instanceId"], "instance-1");
        assert_eq!(value["contentId"], "project-1");
        assert_eq!(value["action"]["destination"], "instance_details");
        let decoded: LauncherNotification = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, item);
    }

    #[test]
    fn historical_notification_json_round_trips_without_changing_original_fields() {
        let historical = serde_json::json!({
            "id": "legacy-notification",
            "type": "instance_created",
            "title": "Instance created",
            "message": "Survival Plus was created.",
            "timestamp": 50,
            "read": true,
            "severity": "success",
            "instanceId": "instance-1",
            "instanceName": "Survival Plus",
            "contentId": null,
            "action": null,
            "dedupeKey": null,
            "persistent": true
        });

        let decoded: LauncherNotification = serde_json::from_value(historical.clone()).unwrap();

        assert_eq!(serde_json::to_value(decoded).unwrap(), historical);
    }

    #[test]
    fn notification_translation_references_survive_persistence_round_trips() {
        let mut encoded = serde_json::to_value(notification_from_input(input(None), 50)).unwrap();
        encoded["titleTranslation"] = serde_json::json!({
            "key": "events.instanceCreated.title"
        });
        encoded["messageTranslation"] = serde_json::json!({
            "key": "events.instanceCreated.message",
            "params": { "instanceName": "Survival Plus" }
        });

        let decoded: LauncherNotification = serde_json::from_value(encoded.clone()).unwrap();

        let serialized = serde_json::to_value(&decoded).unwrap();
        assert_eq!(serialized["titleTranslation"], encoded["titleTranslation"]);
        assert_eq!(
            serialized["messageTranslation"],
            encoded["messageTranslation"]
        );
    }

    #[test]
    fn notification_inputs_reject_unreviewed_translation_keys() {
        let mut invalid = input(None);
        invalid.title_translation = Some(NotificationTranslation {
            key: "events.unreviewed.title".to_string(),
            params: BTreeMap::new(),
        });
        assert!(validate_input(&invalid).is_err());

        let mut valid = input(None);
        valid.title_translation = Some(NotificationTranslation {
            key: "events.updateAvailable.title".to_string(),
            params: BTreeMap::new(),
        });
        assert!(validate_input(&valid).is_ok());
    }

    #[test]
    fn notification_input_rejects_unsupported_types_and_unbounded_text() {
        let mut bad_type = input(None);
        bad_type.notification_type = "secret_dump".to_string();
        assert!(validate_input(&bad_type).is_err());
        let mut long_message = input(None);
        long_message.message = "x".repeat(501);
        assert!(validate_input(&long_message).is_err());
    }

    #[test]
    fn notification_actions_require_valid_instance_context() {
        let mut invalid = input(None);
        invalid.action.as_mut().unwrap().instance_id = None;
        assert!(validate_input(&invalid).is_err());
        let valid = input(None);
        assert!(validate_input(&valid).is_ok());
    }

    #[test]
    fn duplicate_dedupe_keys_are_rejected() {
        let mut notifications = vec![notification_from_input(input(Some("same")), 1)];
        assert!(!insert_notification(
            &mut notifications,
            notification_from_input(input(Some("same")), 2)
        ));
        assert_eq!(notifications.len(), 1);
    }

    #[test]
    fn a_different_update_target_version_has_a_distinct_dedupe_key() {
        let mut notifications = vec![notification_from_input(
            input(Some("update:project-1:v2")),
            1,
        )];
        assert!(insert_notification(
            &mut notifications,
            notification_from_input(input(Some("update:project-1:v3")), 2)
        ));
        assert_eq!(notifications.len(), 2);
    }

    #[test]
    fn update_dedupe_keys_remain_after_visible_history_is_cleared() {
        let mut dedupe_keys = Vec::new();
        assert!(remember_dedupe_key(
            &mut dedupe_keys,
            Some("update:instance:project:v2")
        ));
        let mut visible_notifications = vec![notification(1, false)];
        visible_notifications.clear();
        assert!(!remember_dedupe_key(
            &mut dedupe_keys,
            Some("update:instance:project:v2")
        ));
        assert!(remember_dedupe_key(
            &mut dedupe_keys,
            Some("update:instance:project:v3")
        ));
    }

    #[test]
    fn dedupe_key_history_is_bounded() {
        let mut keys = Vec::new();
        for index in 0..=MAX_DEDUPE_KEYS {
            assert!(remember_dedupe_key(
                &mut keys,
                Some(&format!("key-{index}"))
            ));
        }
        assert_eq!(keys.len(), MAX_DEDUPE_KEYS);
        assert_eq!(keys.first().map(String::as_str), Some("key-1"));
    }

    #[test]
    fn retention_prefers_removing_old_read_items_and_preserves_unread_items() {
        let mut notifications = (0..=MAX_NOTIFICATIONS)
            .map(|index| notification(index as u64, index != MAX_NOTIFICATIONS))
            .collect::<Vec<_>>();
        trim_notifications(&mut notifications);
        assert_eq!(notifications.len(), MAX_NOTIFICATIONS);
        assert!(notifications.iter().any(|item| !item.read));
        assert!(notifications.iter().all(|item| item.timestamp > 0));
    }

    #[test]
    fn notification_limit_is_bounded_even_when_every_item_is_unread() {
        let mut notifications = (0..=MAX_NOTIFICATIONS)
            .map(|index| notification(index as u64, false))
            .collect::<Vec<_>>();
        trim_notifications(&mut notifications);
        assert_eq!(notifications.len(), MAX_NOTIFICATIONS);
        assert!(notifications
            .iter()
            .any(|item| item.timestamp == MAX_NOTIFICATIONS as u64));
    }
}
