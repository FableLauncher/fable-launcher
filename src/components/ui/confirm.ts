// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import { isTauri } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";

export async function confirmAction(message: string, title?: string): Promise<boolean> {
  if (isTauri()) return confirm(message, title ? { title, kind: "warning" } : { kind: "warning" });
  return window.confirm(message);
}
