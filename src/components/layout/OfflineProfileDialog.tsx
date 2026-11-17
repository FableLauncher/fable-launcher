// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type FormEvent } from "react";
import { validateOfflineUsername } from "../../features/accounts/offlineUsernameModeration";
import type { OfflineProfile } from "../../types/instance";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

interface OfflineProfileDialogProps {
  isOpen: boolean;
  profile: OfflineProfile | null;
  onClose: () => void;
  onSave: (username: string, editingProfile: OfflineProfile | null) => Promise<OfflineProfile>;
}

export function OfflineProfileDialog({ isOpen, profile, onClose, onSave }: OfflineProfileDialogProps) {
  const [username, setUsername] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setUsername(profile?.username ?? "");
      setError("");
    }
  }, [isOpen, profile]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, saving]);

  const usernameError = validateOfflineUsername(username);
  const visibleUsernameError = username ? usernameError : null;
  const existingProfileNeedsReplacement = profile !== null && username === profile.username && usernameError !== null;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (usernameError) {
      setError(usernameError);
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave(username, profile);
      onClose();
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Unable to save the offline profile.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} title="Offline Profile" onClose={onClose}>
      <form className="instance-form" onSubmit={submit}>
        <label>
          <span>Username</span>
          <input
            value={username}
            onChange={(event) => {
              setUsername(event.target.value);
              setError("");
            }}
            minLength={3}
            maxLength={16}
            pattern="[A-Za-z0-9_]{3,16}"
            autoComplete="off"
            autoFocus
            required
            aria-invalid={Boolean(error || visibleUsernameError)}
            aria-describedby={visibleUsernameError ? "offline-username-error" : undefined}
          />
        </label>
        <p className="instance-form-note">Offline Mode is for local play. Use a Microsoft account for online Minecraft services.</p>
        {existingProfileNeedsReplacement ? (
          <p className="instance-form-note">
            This saved offline profile name does not meet the current policy. Choose a compliant replacement to add a new offline identity; the existing profile remains saved. The replacement has a different UUID, which may affect player identity on servers. Worlds and instance data are not changed.
          </p>
        ) : null}
        {profile ? <p className="instance-form-note">Offline UUID: {profile.uuid}</p> : null}
        {visibleUsernameError ? <p id="offline-username-error" className="instance-form-error" role="alert">{visibleUsernameError}</p> : error ? <p className="instance-form-error" role="alert">{error}</p> : null}
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving}>{saving ? "Saving..." : "Save Profile"}</Button>
        </div>
      </form>
    </Modal>
  );
}