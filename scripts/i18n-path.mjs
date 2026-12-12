// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

export function normalizeSourcePath(path) {
  return path.trim().replaceAll("\\", "/").replace(/^\.?\//, "");
}

export function matchesSourcePath(pattern, file) {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        expression += "(?:.*/)?";
        index += 1;
      } else {
        expression += ".*";
      }
    } else if (character === "*") {
      expression += "[^/]*";
    } else {
      expression += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${expression}$`).test(file);
}
