# Fable Launcher Security Review

**Scope:** Read-only investigation of the reported VirusTotal behavior tags and ATT&CK mappings. Neither executable nor installer was run, extracted, rebuilt, uploaded, or modified. No private VirusTotal account was accessed.

## Summary

No VirusTotal HTML/JSON behavior report or sandbox-event export was found in the project. Therefore the tags `obfuscated` and `self-delete`, the reported ATT&CK mappings, the underlying events, and any difference between the installer and standalone executable could not be independently verified. MITRE ATT&CK labels alone are not evidence that a particular API call or behavior was recorded.

A prior source review identified a separate, confirmed conditional network issue in the Modrinth pack download path: pack-provided HTTPS URLs are not restricted to trusted destinations. There is no evidence connecting this issue to the reported VirusTotal detections.

## Findings

| Behavior / finding | Evidence | Affected file or process | Severity | Confidence |
|---|---|---|---|---:|
| Reported `self-delete` tag | No saved behavior report or event trace was available. Static source review found no self-delete path. Source does remove launcher-managed temporary/staging files, deletes instance data on an instance-removal action, and deletes selected managed Java runtimes only after checking that they are under the launcher runtime directory. | Launcher source; exact process and paths reported by VirusTotal are unavailable. Relevant source: `src-tauri/src/instances/storage.rs`, `src-tauri/src/instances/mod.rs`, `src-tauri/src/java/manager.rs`. | Unverified; no suspicious behavior established | 8/10 for the source-review observations |
| Reported Process Injection / Sandbox Evasion / Subvert Trust Controls mappings | No report events or API details were available. Static source review found no process-injection APIs, Defender/firewall changes, or sandbox/debugger/VM checks. Java discovery reads registry values; no registry-write API was identified in that reviewed path. | Launcher source; exact process, API, and event are unknown. Relevant source: `src-tauri/src/java/detection.rs`, `src-tauri/src/system/process.rs`. | Unverified; no suspicious behavior established | 8/10 for the source-review observations |
| Process execution | Source launches Java for runtime verification and Minecraft, opens an instance folder with Explorer, and opens a system browser for sign-in. The Inno script offers an optional post-install launch that is unchecked by default. These are source-defined behaviors, not observed sandbox events. | Launcher and, if the user selects the option, installer. Relevant source: `src-tauri/src/java/detection.rs`, `src-tauri/src/minecraft/process.rs`, `src-tauri/src/instances/mod.rs`, `src-tauri/src/auth.rs`, `installer/FableLauncher.iss`. | Expected application behavior | 9/10 |
| Application Layer Protocol / network behavior | Source configures requests to Microsoft/Xbox/Minecraft authentication services, Mojang metadata and assets, Java providers, and mod-loader repositories. OAuth also uses an ephemeral loopback callback. No network-event report was available, so these are not confirmed connections or destinations contacted during analysis. | Launcher; exact sandbox destinations and transfer details unknown. Relevant source includes `src-tauri/src/auth.rs`, `src-tauri/src/minecraft/manifest.rs`, `src-tauri/src/java/manager.rs`, and `src-tauri/src/loaders.rs`. | Expected application behavior; report mapping unverified | 8/10 |
| Conditional SSRF in third-party modpack downloads | Prior code review found that pack-supplied URLs are checked for HTTPS/basic validity but not restricted to trusted hosts or local/private-network destinations before requests are made. Hash validation occurs after transfer. This is a real code-path concern, but no available evidence associates it with the VirusTotal report. | `src-tauri/src/instances/content.rs` and `src-tauri/src/downloads/manager.rs`; request originates from the launcher process when installing a pack. | Medium | 8/10 |
| Reported Data Destruction mapping | No report event, deleted path, command, or API detail was available. The source review found user-initiated instance/runtime removal and cleanup of launcher-managed staging files, but no evidence of broad or self-deletion. | Exact process and paths from VirusTotal are unknown. | Unverified; no destructive behavior established | 7/10 |
| Installer and standalone comparison | The Inno Setup script names `src-tauri/target/release/fable-launcher.exe` as its intended payload. The installer was not safely extracted and no reports for either artifact hash were available. Shared or matching tags, if present, would not prove identical event traces. | `dist/FableLauncher-Setup.exe` and `src-tauri/target/release/fable-launcher.exe`. | Unknown | 10/10 that comparison cannot be made from available evidence |

## Recommended next diagnostic step

Obtain the public VirusTotal behavior-report exports or permalinks for the exact SHA-256 values of both artifacts. Compare each report separately, focusing on process trees, file and registry events, command lines, API calls, and network destinations. Distinguish recorded events from engine-inferred ATT&CK labels. Do not infer identical behavior from shared tags.

## Limitations

- No saved VirusTotal behavior report was found in the project during the investigation.
- Neither artifact was executed, unpacked, or uploaded.
- No vendor-specific cause for any detection was established.
- Static source review cannot prove the complete runtime behavior of compiled artifacts or dependencies.
- The workspace has no Git metadata, so the artifacts could not be tied to a source revision.
