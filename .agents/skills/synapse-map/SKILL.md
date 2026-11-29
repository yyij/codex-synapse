---
name: synapse-map
description: Launch or check this repository's Codex Synapse conversation map from a local Codex chat. Use for 打开会话地图, launch Synapse, inspect server status, or stop its launcher-managed server.
---

Run the project launcher from the repository that contains this skill.

- Open the packaged Windows app with `node scripts/launch-windows.mjs` when the user asks for the Windows app or an independent window. If a build is unavailable, report the missing package and use the browser launcher when the user asks for it.
- Open the user's local Codex history in the map with `node scripts/launcher.mjs start --mode desktop --open`. A different local workspace can be scoped with `--workspace <absolute-directory>` when the user has named it.
- Open the sample map with `node scripts/launcher.mjs start --mode demo --open` when the user asks for demonstration data.
- Check or stop a launcher-managed server with `node scripts/launcher.mjs status --mode desktop` or `node scripts/launcher.mjs stop --mode desktop`. Match any explicit port or workspace used to start it.

Return the reported loopback URL when the server is running. A conflict means the port belongs to another service or workspace. Use a separate port for the intended map. The desktop map imports saved history and creates forks in the project's isolated Codex store. Continue a personal chat in the desktop app via its source link.
