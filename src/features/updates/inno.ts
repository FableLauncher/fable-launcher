// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { invoke } from "@tauri-apps/api/core";

export interface InnoUpdateProgress {
  operationId: string | null;
  status: string;
  channel: string;
  installedVersion: string;
  availableVersion: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percentage: number | null;
  bytesPerSecond: number | null;
  message: string | null;
  errorCode: string | null;
}

let checkRequest: Promise<InnoUpdateProgress> | null = null;
let installRequest: Promise<InnoUpdateProgress> | null = null;

export function getInnoUpdateState() {
  return invoke<InnoUpdateProgress>("get_inno_update_state");
}

export function checkForInnoUpdates() {
  if (checkRequest) return checkRequest;
  const request = invoke<InnoUpdateProgress>("check_for_inno_updates");
  checkRequest = request;
  void request.finally(() => {
    if (checkRequest === request) checkRequest = null;
  }).catch(() => undefined);
  return request;
}

export function startInnoUpdate() {
  if (installRequest) return installRequest;
  const request = invoke<InnoUpdateProgress>("start_inno_update");
  installRequest = request;
  void request.finally(() => {
    if (installRequest === request) installRequest = null;
  }).catch(() => undefined);
  return request;
}
