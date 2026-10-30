# Skins and Capes

## Microsoft accounts

The skin library has two collections: **Saved Skins** (imports and account skins together) and the bundled, read-only **Default Skins**. Saved skins are persisted per account with their texture, model, stable ID, name, timestamp, and origin. Older library entries without origin metadata are treated as imported; their IDs, selections, names, and texture files are retained.

Fable saves the authenticated profile's current skin into that account's existing Saved Skins library when it loads the profile. Before an account skin update, it fetches and persists the currently active PNG and model, or verifies that an identical texture/model is already saved. If fetching or saving that skin fails, Fable stops before upload and reports the error. Matching uses decoded texture pixels and model, so the same appearance reuses its existing entry rather than creating duplicates. Selecting or previewing a saved skin does not contact Minecraft.

The **Apply to Minecraft Account** action requires confirmation, including the effect on other launchers, before it uploads the PNG. The backend validates the saved asset and account type, requires an explicit Classic or Slim model, uploads it, refreshes the authenticated profile, and only returns success when the refreshed active skin matches the submitted pixels and model. The UI then displays that refreshed profile skin. On an error, the previously displayed skin remains in place; upload acceptance alone is not treated as confirmation.

The implementation uses:

- `GET https://api.minecraftservices.com/minecraft/profile` for the authenticated profile and active skin/cape state.
- `POST https://api.minecraftservices.com/minecraft/profile/skins` with multipart fields `variant` (`classic` or `slim`) and `file` (`image/png`) to upload and activate a skin.
- `PUT https://api.minecraftservices.com/minecraft/profile/capes/active` with JSON `{"capeId":"<owned cape UUID>"}` to activate an owned official cape.
- `DELETE https://api.minecraftservices.com/minecraft/profile/capes/active` to hide the active official cape.

Request shapes were checked against the public Minecraft API endpoint reference and Modrinth's implementation of the same authenticated operations: [Mojang API reference](https://minecraft.wiki/w/Mojang_API#Upload_skin) and [Modrinth Minecraft Services client](https://github.com/modrinth/code/blob/main/packages/app-lib/src/state/minecraft_skins/mojang_api.rs). Before cape activation, Fable verifies the cape against both the authenticated profile and the profile-scoped synchronized cache. It refreshes the profile after the operation before changing displayed state. A failed cape refresh preserves the last valid cached cape list.

Microsoft access and refresh tokens are only obtained and refreshed in Rust through the existing credential flow. They are not passed to the frontend, the local appearance integration, or Minecraft as a substitute for the official session.

## Offline accounts and mod-loader support

Offline skins and custom capes remain account-scoped and use the existing Saved Skins and cape libraries. On launch, Fable reads the selected local PNG bytes and model metadata, then starts a per-launch Yggdrasil-compatible HTTP service bound to `127.0.0.1` on an operating-system-assigned port. It registers only that offline profile and its selected textures. The profile UUID is the existing name-based offline UUID; it is not regenerated. A selected Slim skin receives `model: "slim"` metadata, Classic skins omit that metadata, a selected cape is included as `CAPE`, and No Cape omits it. PNGs served to Minecraft are decoded and re-encoded to strip unrelated PNG chunks.

Fable uses Authlib-Injector at the Authlib/profile-texture layer. It is a Java agent, not a Minecraft mod: no skin-related JAR is added to an instance's `mods` directory. The server and its ephemeral RSA signing key are isolated to a single launch. The service exposes root metadata, `/status`, `POST /api/profiles/minecraft`, `GET /sessionserver/session/minecraft/profile/{uuid}`, and `GET /textures/{sha256}`. It does not proxy remote URLs or accept arbitrary file paths. If provider startup or artifact verification fails, Fable emits a clear appearance warning and allows the game to launch without the requested local appearance. The service is stopped when that game process exits or process creation fails.

### Agent provenance and licensing

- Authlib-Injector **1.2.8**, official release: [v1.2.8](https://github.com/yushijinhun/authlib-injector/releases/tag/v1.2.8).
- Download: [authlib-injector-1.2.8.jar](https://github.com/yushijinhun/authlib-injector/releases/download/v1.2.8/authlib-injector-1.2.8.jar).
- Size: 349,681 bytes. SHA-256: `9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10` (the digest published by the official GitHub release asset API).
- The unmodified JAR is cached under Fable's application data and verified against both pinned size and digest before execution. Downloads are HTTPS-only and limited to the official release host and GitHub release-asset hosts. Runtime updates are not automatic.
- The release's [`COPYING.md`](https://github.com/yushijinhun/authlib-injector/blob/v1.2.8/COPYING.md) states AGPL-3.0-or-later with the AUTHLIB-INJECTOR exception. The exception expressly covers loading the unmodified work as a Java agent. Fable does not modify or bundle the agent in its installer; it downloads the pinned artifact for the user at runtime. For distributions that choose to redistribute the agent, include its unmodified binary and the upstream AGPLv3-with-authlib-injector-exception notice/source information.
- The upstream v1.2.8 README says the agent targets Java 8 and is built with JDK 17+. Fable continues to resolve the Java runtime from the installed Minecraft metadata; individual runtime and loader combinations have not been smoke-tested.

### Compatibility and verification status

The integration shares the launch path across loader types and injects the agent as a JVM argument before the main class, only for offline profiles with a selected skin or cape. It also sets Authlib-Injector's documented `-Dauthlibinjector.noLogFile` option so agent logs are not written into the instance working directory. The game is not blocked when the optional provider cannot be prepared. The agent release notes mention fixes for Minecraft 26.3 snapshots 2 and 3; that is not evidence that all Minecraft versions or loader wrappers work.

| Minecraft release | Loader | Java runtime | Result |
|---|---|---|---|
| None yet | Vanilla | Minecraft-selected runtime (agent targets Java 8) | Provider/protocol unit tests only; in-game skin and cape rendering unverified |
| None yet | Fabric | Minecraft-selected runtime (agent targets Java 8) | Provider/protocol unit tests only; loader launch and rendering unverified |
| None yet | Quilt | Minecraft-selected runtime (agent targets Java 8) | Provider/protocol unit tests only; loader launch and rendering unverified |
| None yet | Forge | Minecraft-selected runtime (agent targets Java 8) | Provider/protocol unit tests only; loader launch and rendering unverified |
| None yet | NeoForge | Minecraft-selected runtime (agent targets Java 8) | Provider/protocol unit tests only; loader launch and rendering unverified |

This table deliberately does not claim cross-version or in-game compatibility. The exact Minecraft/Authlib/loader/Java combinations still need native smoke tests. No live game or account was available for those tests.

No CustomSkinLoader is installed or required by the new launch path. Fable does not remove old CustomSkinLoader JARs or configuration from existing instances: files may be user-owned, and ownership cannot safely be assumed. If an old launcher-installed JAR is present, back up the instance first and manually inspect its provenance before removal; never run broad instance cleanup. This implementation makes no recommendation to add another skin mod.

The prior Fable-managed artifact was named `CustomSkinLoader_Universal-15.1.jar`, had a size of 222,917 bytes, and used SHA-512 `1c3ee525200d3dff69b19d4667f0c40155d0a8eedcfed4749ec8883fcf169bcf1123942a87ca73ecf46002fded35ec653bb902b0d3900c42f4eab0323793daf2`. For a reversible manual migration, close the game, back up the instance, verify both the exact filename and digest, then move only that matching JAR out of `mods` into a clearly named backup folder. Leave `CustomSkinLoader` configuration and all other JARs untouched unless their ownership is separately established. This change did not scan user instances, move files, or perform cleanup.

Microsoft accounts continue to use official Minecraft authentication and account-cosmetic APIs. The local offline service never receives Microsoft credentials. Offline imported capes are only local texture properties and are not uploaded as official account capes; other players are not guaranteed to see an offline profile's local appearance on multiplayer servers.

### Manual offline appearance smoke test

These checks require the native Windows Tauri application and installed game/loader versions. Record exact Minecraft version, loader, Java runtime, agent version, and each result:

1. Select an offline profile and a saved imported skin; launch Vanilla and confirm the skin in-game.
2. Change the selected skin in Fable, relaunch, and confirm the new texture and Classic/Slim model.
3. Select an imported cape, then No Cape, and verify both results.
4. Repeat on Fabric and Quilt, then Forge and NeoForge.
5. Launch a Microsoft account and confirm official authentication and cosmetics are unaffected.
6. If practical, launch two offline profiles concurrently with different skins and capes.
7. Treat local single-player rendering and multiplayer visibility as separate results.

## Native-app verification checklist

These checks require a built Fable desktop app and real Minecraft profiles; unit tests do not establish in-game compatibility.

1. On a Microsoft account, select a custom skin, choose Classic or Slim, confirm **Apply to Minecraft Account**, restart Fable, then launch vanilla Minecraft and check the rendered skin.
2. Confirm the official profile skin changed in another Minecraft launcher/client after Minecraft's profile propagation delay.
3. On an account with an owned official cape, activate it and verify the refreshed account state and vanilla rendering; on an account with no capes, verify the empty state and that no cape is fabricated.
4. Import a custom cape on a Microsoft account and verify it remains a local preview and is never offered as an official account cape.
5. Verify offline skin rendering independently for every exact Minecraft/loader/Java combination; no combination is currently recorded as native-tested.
6. Verify offline cape rendering independently for every exact combination.
7. Select **No Cape** for an offline account and verify that the selected cape is disabled.
8. Do not infer support for untested Minecraft versions or loader releases.
9. Switch between Microsoft and offline accounts and verify each keeps its own official/offline identity and selected appearance. Verify Microsoft accounts are never routed through offline authentication.
10. Restart Fable and verify that accounts, local skin selections, cape selections, and synchronized official capes persist.
11. Simulate or observe a failed profile/cape request and provider startup failure; verify the warning is actionable, saved appearance data remains untouched, and the provider stops with the game process.
