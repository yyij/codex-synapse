# Codex Synapse

**English | [简体中文](./README.zh-CN.md)**

**Current version: v0.11.0** · [Changelog](./CHANGELOG.md)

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
- Resize the workspace, session, and turn-detail panes. Hover over a card to continue or branch, and choose whether to move cards by their handles or their bodies.
- Use the settings page or the top-bar status menu to switch between sync and browse-only modes. Select a model and its supported reasoning effort, then inspect the recorded settings for a turn in its details.
- Create native Codex projects from Synapse. When the connected App Server controls a running turn, send a follow-up or stop generation. Supported native sessions can also be deleted after confirmation.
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

Synapse serves the interface on `127.0.0.1`. Desktop compatibility depends on the local Codex database schema and App Server protocol. The map refreshes saved history using native session and turn IDs. Live control of the same turn from both apps requires a shared App Server connection. When a separate Codex process holds the write lock, use **在 Codex 中打开** to continue there. The portable Windows executable is unsigned. See the [roadmap](./docs/roadmap.md) and [contribution guide](./CONTRIBUTING.md).

## License

Released under the [MIT License](./LICENSE). The Windows build includes Electron and preserves its bundled license notices.

## Relationship to dsh-synapse

**[dsh-synapse](https://github.com/liangmianya/dsh-synapse)**, created by **liangmianya**, is the inspiration for the conversation-map concept and branch-oriented workflow. The shared design is to make turns and fork points visible on a canvas while keeping sessions in their native system. Thanks to the upstream maintainers and contributors for that design. Codex Synapse is an independently maintained implementation for OpenAI Codex.

| Aspect | dsh-synapse | Codex Synapse |
| --- | --- | --- |
| Host and launch | A DeepSeek Harness plugin. The map opens from the DSH interface and uses the existing DSH web server. | A standalone Windows x64 Electron app or a browser map served by Node.js on the local machine. An optional Codex launcher opens the map. |
| Session data | Uses DSH's host and client session services. Native DSH sessions are the source of truth for conversation history. | Uses saved Codex thread and turn IDs. It reads local history through read-only SQLite snapshots and uses Codex App Server for supported native operations. Isolated mode uses a separate project-local Codex store. |
| Map and chat synchronization | Switching sessions in the map or in DSH's native chat keeps the active session in sync. | The map periodically reads saved Codex history, including new turns written in Codex. **在 Codex 打开** jumps to the corresponding thread. Windows native mode can also create or continue that thread through App Server. |
| Branching from a turn | Connects cards at their native DSH fork points. New branches belong to the DSH workspace. | Windows native mode forks supported completed turns through Codex App Server. Forks created from the browser's desktop-history mode go into the project-isolated Codex store. |
| Map gestures and reading | Provides canvas navigation, in-card text selection, and a side panel with full replies and folded tool activity. | Dragging the canvas or a card body pans the map. A card handle moves the card. Text selection and quoting are available in the turn details panel, where full replies and tool output load on demand. |
| Follow-up work | Supports follow-up prompts, quoting replies, editable prompt shortcuts, and archiving shared with DSH's sidebar. | Adds a project overview for decisions, session groups, cross-branch summaries, and editable handoff drafts. Windows native mode uses read-only file permissions for turns started from the map. |
| Getting started | Install the plugin in the appropriate DSH desktop or web profile, then open the map within DSH. | Try the bundled offline demo with Node.js. For native Codex sessions, run the Windows app with a compatible local Codex installation. |

See the [upstream README](https://github.com/liangmianya/dsh-synapse#readme) for dsh-synapse's installation and capabilities, and its [MIT license](https://github.com/liangmianya/dsh-synapse/blob/main/LICENSE) for upstream licensing. The [Codex Synapse integration guide](./docs/desktop-integration.md) explains its own connection to Codex.
