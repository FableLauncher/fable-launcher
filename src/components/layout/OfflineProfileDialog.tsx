// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  getOfflineUsernameErrorCode,
  getOfflineUsernameErrorMessage,
  validateOfflineUsername,
} from "../../features/accounts/offlineUsernameModeration";
import type { OfflineProfile } from "../../types/instance";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { claimEscapeKeydown } from "../ui/escape";

interface OfflineProfileDialogProps {
  isOpen: boolean;
  profile: OfflineProfile | null;
  onClose: () => void;
  onSave: (username: string, editingProfile: OfflineProfile | null) => Promise<OfflineProfile>;
  profileLimitReached?: boolean;
  onProfileLimitReached?: () => void;
}

export function OfflineProfileDialog({ isOpen, profile, onClose, onSave, profileLimitReached = false, onProfileLimitReached = () => undefined }: OfflineProfileDialogProps) {
  const { t } = useTranslation("accounts");
  const [username, setUsername] = useState("");
  const [usernameErrorCode, setUsernameErrorCode] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const validationRequest = useRef(0);

  useEffect(() => {
    if (isOpen) {
      setUsername(profile?.username ?? "");
      setUsernameErrorCode(null);
    }
  }, [isOpen, profile]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || saving || !claimEscapeKeydown(event)) return;
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, saving]);

  useEffect(() => {
    if (!isOpen) return;
    const requestId = ++validationRequest.current;
    if (!username) {
      setUsernameErrorCode(null);
      return;
    }

    const timeout = window.setTimeout(() => {
      void validateOfflineUsername(username, profile?.id ?? null)
        .then((code) => {
          if (validationRequest.current === requestId) setUsernameErrorCode(code);
        })
        .catch(() => {
          if (validationRequest.current === requestId) {
            setUsernameErrorCode("VALIDATION_UNAVAILABLE");
          }
        });
    }, 180);
    return () => {
      window.clearTimeout(timeout);
      if (validationRequest.current === requestId) validationRequest.current += 1;
    };
  }, [isOpen, profile?.id, username]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (profileLimitReached) {
      onProfileLimitReached();
      return;
    }
    setSaving(true);
    try {
      const validationCode = await validateOfflineUsername(username, profile?.id ?? null);
      if (validationCode) {
        setUsernameErrorCode(validationCode);
        return;
      }
      await onSave(username, profile);
      onClose();
    } catch (reason) {
      setUsernameErrorCode(getOfflineUsernameErrorCode(reason) ?? "SAVE_FAILED");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} title={t("offlineProfile.title")} onClose={onClose}>
      <form className="instance-form" onSubmit={submit}>
        <label>
          <span>{t("offlineProfile.username")}</span>
          <input
            value={username}
            onChange={(event) => {
              setUsername(event.target.value);
              setUsernameErrorCode(null);
            }}
            maxLength={16}
            autoComplete="off"
            autoFocus
            aria-invalid={Boolean(usernameErrorCode)}
            aria-describedby="offline-username-helper"
          />
        </label>
        <p
          id="offline-username-helper"
          className={usernameErrorCode ? "instance-form-error" : "instance-form-note"}
          role={usernameErrorCode ? "alert" : "status"}
          aria-live={usernameErrorCode ? "assertive" : "polite"}
        >
          {usernameErrorCode
            ? getOfflineUsernameErrorMessage(usernameErrorCode, (key) => t(key))
            : t("offlineProfile.usernameNeutralHelper")}
        </p>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>{t("offlineProfile.cancel")}</Button>
          <Button type="submit" className={profileLimitReached ? "is-profile-limit" : undefined} aria-disabled={profileLimitReached || undefined} disabled={saving}>{saving ? t("offlineProfile.saving") : t("offlineProfile.save")}</Button>
        </div>
      </form>
    </Modal>
  );
}