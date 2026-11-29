# Codex Synapse

**English | [简体中文](./README.zh-CN.md)**

Codex Synapse is a local conversation map for OpenAI Codex. It shows where a line of work started, which turns are shared by multiple branches, and what each branch decided. It is useful for long investigations, alternative implementations, and handing a project over to another session.

![Codex Synapse demo showing the project session list, branch map, and turn details](./docs/assets/conversation-map.png)

*The browser demo uses bundled fictional conversations. The application interface is currently in Simplified Chinese.*

## Quick start

1. Install [Node.js](https://nodejs.org/) **22.19.0 or later**, then open a terminal in the repository root. The browser demo has no npm dependencies and needs no Codex login.
2. Start the demo.

   ```sh
   node server/main.mjs demo 4318
   ```

3. Open [the demo map](http://127.0.0.1:4318). Select a turn to see the response and tools, then choose **从这里分支** to create a separate branch from that turn. The initial demo shows three conversations and seven visible cards. Its replies are simulated. Press **Ctrl+C** in the terminal to stop the server.

## What you can do

- Search, pan, zoom, fold descendants, and focus on one conversation. Branch edges use the stored fork point when available.
- Inspect turns and tool output, quote part of a reply, and organize project notes, decisions, and handoff drafts.
- In the Windows app, browse the Codex workspace catalog and the current project's sessions in independently collapsible panes. Open a native session in Codex, or use the app to create, continue, and fork supported sessions.
- Use the browser to inspect saved desktop history or choose an isolated App Server for a separate set of sessions.

| Mode | Where it runs | Session behavior |
| --- | --- | --- |
| Demo | Browser or Windows app | Uses bundled fictional history and simulated replies. |
| Native Codex | Windows app | Reads saved project history and sends supported operations to a local Codex App Server. A turn started by Synapse uses read-only file permissions. |
| Desktop history | Browser | Reads saved history for the selected directory and opens source sessions in Codex. Supported forks are written to the project-isolated store. |
| Isolated Codex | Browser or Windows app | Uses a project-local Codex store. Sending requires a configured model and credentials. |

## Windows app

The portable build targets **Windows x64** and bundles Electron. Node.js, PowerShell, and the Windows `curl.exe` and `tar.exe` tools are needed to build it. The extracted application includes its own runtime.

```powershell
npm run build:windows
```

Open the output path in `.runtime/dist/latest.json` or extract the whole generated ZIP and run **Codex Synapse.exe**. To switch to a newer build, exit the older app window first. Select **本机 Codex 会话** and pick a project to use native integration. Native operations require a compatible local Codex installation, and model-backed turns use its configuration.

See the [Windows guide](./docs/windows-app.md), [desktop integration guide](./docs/desktop-integration.md), and [data and rollback guide](./docs/codex-rollback.md) in Chinese.

## Architecture and source layout

```mermaid
flowchart LR
    UI["Browser or Electron renderer"] --> HTTP["Loopback Node.js server"]
    HTTP --> Map["Projection, project notes and handoffs"]
    Map --> Settings["Project-local map state"]
    HTTP --> Provider["Demo, desktop or isolated provider"]
    Provider --> Fixture["Bundled demo fixtures"]
    Provider --> Snapshot["Read-only SQLite snapshots"]
    Provider --> RPC["Codex App Server"]
```

JavaScript ES modules and Node.js provide the server and JSON-RPC client. Node's SQLite module reads snapshots of the saved desktop history. The renderer uses DOM cards for interaction and Canvas 2D for the edges. It mounts cards near the viewport and fetches full turns on demand. Electron supplies the compact Windows shell around the local renderer.

| Path | Purpose |
| --- | --- |
| `server/` | Local HTTP API, session providers, graph projection, and project state |
| `public/` | Conversation map and project overview |
| `desktop/` | Electron shell and Windows controls |
| `scripts/` | Launchers, Windows build, and optional local plugin packaging |
| `test/` | Core tests, protocol fixtures, and browser/Windows acceptance tests |
| `docs/` | Usage, architecture notes, roadmap, and screenshots |

## Verification and limitations

```sh
npm test
npm run test:browser
```

The browser test uses installed Chromium, Chrome, or Edge. Set `SYNAPSE_BROWSER` to its executable path if needed. It covers navigation, branching, cross-pane drag behavior, and a synthetic history with 825 turns. Tests for Codex App Server use project-local stores and a loopback model fixture. They skip when a compatible Codex CLI is unavailable. On Windows, run `npm run test:windows` after building the app to verify the packaged interface.

Synapse serves the interface on `127.0.0.1`. Desktop compatibility depends on the local Codex database schema and App Server protocol. The map refreshes saved history periodically. Codex can retain ownership of a running thread, in which case continue it directly in Codex. The portable Windows executable is unsigned. See the [roadmap](./docs/roadmap.md) for planned work and [contribution guide](./CONTRIBUTING.md) for development checks.

## License

Released under the [MIT License](./LICENSE). The Windows build includes Electron and preserves its bundled license notices.

## Acknowledgments

The conversation-map concept and branch-oriented workflow were inspired by **liangmianya's [dsh-synapse](https://github.com/liangmianya/dsh-synapse)**, a visual conversation workspace for DeepSeek Harness. Credit for the original project and its design goes to its maintainers and contributors. Codex Synapse is an independent implementation for OpenAI Codex, with its own desktop shell and Codex integration. The reference project publishes its own [MIT license](https://github.com/liangmianya/dsh-synapse/blob/main/LICENSE).
