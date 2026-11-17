# fable-launcher

# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## License

Original first-party code for Fable Launcher is licensed under Apache-2.0; see [LICENSE](./LICENSE) and [NOTICE](./NOTICE). Third-party dependencies and assets remain under their respective licenses and attributions.

## Discord Rich Presence

Fable Launcher uses the MIT-licensed [`discord-rich-presence`](https://crates.io/crates/discord-rich-presence) Rust crate to publish activities through the Discord desktop client's local IPC. Rich Presence is enabled by default in **Settings â†’ Discord** and never starts Discord or requests a bot token. Existing settings that explicitly store `discordRichPresenceEnabled: false` remain disabled.

The Discord application identifier is defined once as `DISCORD_APPLICATION_ID` in `src-tauri/src/discord_presence.rs`. The configured public Application ID is `1560613234812264458`; replace that value only when changing the Discord application.

To configure and test the Discord application:

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Copy its **Application ID** (not a bot token) into `DISCORD_APPLICATION_ID`.
3. In the application's Rich Presence assets, upload `src/assets/fable-logo.jpeg` and set its asset key to `fable_flame` to match `FABLE_ASSET_KEY` in `src-tauri/src/discord_presence.rs`.
4. Run the desktop launcher with the Discord desktop client open. Rich Presence is enabled by default; use **Settings â†’ Discord â†’ Show Fable Launcher activity** to change it.
5. Confirm Discord shows **Playing Fable Launcher** and the browsing/preparing/playing state. Start and exit a Minecraft instance from Fable to verify game-state transitions.

The Rich Presence integration test suite uses a mocked IPC connection. A real activity requires a locally running Discord desktop client and a registered application with its uploaded asset.

## Secure Auto-Updates

Fable Launcher is being prepared for the official Tauri v2 updater using signed Windows NSIS bundles. Runtime updating is disabled unless an updater-enabled build is explicitly configured with a Tauri public verification key; the current fixed-tag releases do not yet contain compatible signed updater artifacts. Review [docs/secure-updates.md](./docs/secure-updates.md) for exact channel pointers, key provisioning, and release setup.

## Modrinth Download URL Policy

Modrinth project files, project icons, and `.mrpack` file downloads are accepted only from `https://cdn.modrinth.com` on the standard HTTPS port. Redirects are followed manually (up to five), and every target is checked against the same host policy. The launcher resolves each target, rejects non-public IPv4/IPv6 addresses, and pins the checked addresses for that request to prevent DNS rebinding. These guarded requests bypass configured HTTP proxies so the connection uses the addresses that were validated.

External download mirrors embedded in `.mrpack` indexes are not currently allowlisted and will be rejected. Supporting additional hosts requires reviewing and explicitly adding each trusted hostname.

## Skins and Capes

Microsoft account cosmetics are read from the authenticated Minecraft Java profile. Applying a custom skin is a separate, explicitly confirmed operation that uploads the selected PNG to that profile; owned cape activation and hiding use Minecraft's profile cape operations. Imported capes remain local previews and are never uploaded as official capes. Authentication tokens stay in the Rust backend and existing secure credential storage.

Offline local skins and capes use a checksum-pinned Authlib-Injector Java agent and a per-launch loopback Yggdrasil texture service; no Minecraft skin mod is installed. Exact Minecraft-version, loader, Java-runtime, and in-game rendering compatibility has not yet been smoke-tested. Microsoft profiles never use this local appearance integration. See [docs/skins-and-capes.md](./docs/skins-and-capes.md) for the protocol, agent provenance, limitations, and native-app verification checklist.

## System Tray and Game Window Behavior

Fable Launcher creates one native Tauri system-tray icon using the configured application flame icon. Its menu restores or hides the existing window, or explicitly quits the application. **Settings â†’ Application Behavior** controls minimizing on window close, minimizing after a confirmed Minecraft process start, and restoring after all Fable-launched Minecraft processes exit. These preferences default to enabled and are independently configurable. Manually hiding or closing the launcher does not cause a game-exit restore.

The Tauri single-instance plugin forwards a repeated launch to the existing process and restores its main window. Tray startup failures are logged and leave ordinary window-close behavior available.

Legacy settings receive the enabled defaults for missing tray and Discord fields. A saved Discord `false` is preserved: older releases used that value both as the default and for explicit opt-outs, so those cases cannot be distinguished safely for a one-time migration.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)
