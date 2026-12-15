// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

test("application error copy is translated in all supported locales", () => {
  for (const locale of ["en", "es", "de", "ru", "pt-BR"]) {
    const catalogue = JSON.parse(readFileSync(
      new URL(`../src/i18n/locales/${locale}/errors.json`, import.meta.url),
      "utf8",
    ));
    assert.ok(catalogue.applicationError, `${locale} application error copy exists`);

    for (const key of ["title", "description", "goHome"]) {
      assert.equal(typeof catalogue.applicationError[key], "string");
      assert.ok(catalogue.applicationError[key].trim());
    }
  }
});

test("error screen renders translated copy without technical exception details", () => {
  const screenUrl = new URL("../src/components/layout/ApplicationErrorScreen.tsx", import.meta.url);
  assert.equal(existsSync(screenUrl), true, "shared application error screen exists");

  const screenSource = readFileSync(screenUrl, "utf8");
  assert.match(screenSource, /applicationError\.(title|description|goHome)/);
  assert.doesNotMatch(screenSource, /error\.(message|stack)|componentStack/);
});

test("diagnostic sanitization redacts credentials and local paths", async () => {
  const runtimeUrl = new URL("../src/features/errors/runtime.ts", import.meta.url);
  assert.equal(existsSync(runtimeUrl), true, "diagnostic sanitization helper exists");
  const { sanitizeSensitiveText } = await import(runtimeUrl.href);
  const sanitized = sanitizeSensitiveText(
    `access_token=SECRET password=hunter2 api_key=KEYVALUE token=RAWTOKEN C:\\private\\trace Bearer secret-value "refresh_token": "refresh secret"`,
  );

  assert.equal(sanitized, 'access_token=<redacted> password=<redacted> api_key=<redacted> token=<redacted> <path> Bearer <redacted> "refresh_token=<redacted>"');
});

test("error boundary derives fallback state from a render error", () => {
  const boundaryUrl = new URL("../src/components/layout/ApplicationErrorBoundary.tsx", import.meta.url);
  assert.equal(existsSync(boundaryUrl), true, "shared application error boundary exists");

  const boundarySource = readFileSync(boundaryUrl, "utf8");
  assert.match(boundarySource, /static getDerivedStateFromError/);
});

test("only ErrorEvents containing an Error are promoted to page recovery", async () => {
  const runtimeUrl = new URL("../src/features/errors/runtime.ts", import.meta.url);
  assert.equal(existsSync(runtimeUrl), true, "runtime error classifier exists");
  const { isRuntimeJavaScriptError } = await import(runtimeUrl.href);

  assert.equal(isRuntimeJavaScriptError(new Error("failure")), true);
  assert.equal(isRuntimeJavaScriptError(null), false);
});

test("non-Error values thrown during rendering are normalized safely", async () => {
  const runtimeUrl = new URL("../src/features/errors/runtime.ts", import.meta.url);
  const { normalizeThrownValue } = await import(runtimeUrl.href);

  assert.equal(normalizeThrownValue("render failure").message, "render failure");
  assert.equal(
    normalizeThrownValue({ message: "password=secret" }).message,
    "A non-Error value was thrown (object).",
  );
});

test("page recovery isolates page content and navigates Home without replacing the shell", () => {
  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const sidebarIndex = appSource.indexOf("<Sidebar ");
  const mainIndex = appSource.indexOf('<main ref={mainContentRef} className="main-content">');
  const mainEndIndex = appSource.indexOf("</main>", mainIndex);
  assert.ok(sidebarIndex >= 0 && sidebarIndex < mainIndex, "sidebar remains outside page recovery");
  assert.ok(mainIndex >= 0 && mainEndIndex > mainIndex, "page content has a dedicated main region");

  const pageRegion = appSource.slice(mainIndex, mainEndIndex);
  assert.match(pageRegion, /<ApplicationErrorBoundary[\s\S]*?key=\{pageErrorBoundaryKey\}[\s\S]*?context="page"[\s\S]*?onGoHome=\{recoverPageError\}/);
  assert.match(pageRegion, /\{renderPage\(\)\}/);
});

test("launcher root recovery preserves console handling and logs promise rejections only", () => {
  const mainSource = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");

  assert.match(mainSource, /<ApplicationErrorBoundary[\s\S]*?context="application"/);
  assert.match(mainSource, /window\.addEventListener\("unhandledrejection",[\s\S]*?reportUnexpectedFrontendError/);
  assert.match(mainSource, /function reportUnexpectedFrontendError[\s\S]*?console\.error/);
  assert.doesNotMatch(mainSource, /unhandledrejection[\s\S]{0,500}?preventDefault/);
  assert.match(mainSource, /Minecraft console React rendering failed/);
  assert.match(mainSource, /initializeI18n\(\)[\s\S]*?catch/);
  assert.match(mainSource, /try\s*\{\s*mountApplication\(\);\s*\}\s*catch/);
  assert.match(mainSource, /Fable Launcher initialization failed/);
});
