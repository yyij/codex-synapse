# Codex Synapse

**[English](./README.md) | 简体中文**

**当前版本 v0.11.0** · [更新记录](./CHANGELOG.md)

Codex Synapse 是面向 OpenAI Codex 的本地会话地图。它把长会话拆成轮次，标出分支从哪一轮开始、哪些历史由多条分支共享，以及每条路线留下的决定。适合长期排查、比较实现方案和跨会话交接。

![Codex Synapse 演示界面，显示项目会话列表、分支地图和轮次详情](./docs/assets/conversation-map.png)

*截图来自浏览器演示，内容为内置的虚构会话。当前应用界面为简体中文。*

## 快速入门

1. 安装 [Node.js](https://nodejs.org/) **22.19.0 或更高版本**，在仓库根目录打开终端。浏览器演示无需安装 npm 依赖，也无需登录 Codex。
2. 启动演示。

   ```sh
   node server/main.mjs demo 4318
   ```

3. 打开[演示地图](http://127.0.0.1:4318)。点一张轮次卡片查看回复和工具，再选 **从这里分支**，从该轮创建独立分支。初始地图包含三条会话、七张可见卡片，演示回复由本地模拟生成。按 **Ctrl+C** 停止服务。

## 可以做什么

- 搜索、平移、缩放、折叠后续节点，或聚焦当前会话。地图会在有记录时按实际分叉点连线。
- 查看轮次和工具输出、引用一段回复，整理项目笔记、决定和交接稿。
- 在 Windows 应用中分别展开或收起 Codex 工作区和当前项目会话。可以在 Codex 打开原会话，也可以从地图创建、接续和分叉受支持的会话。
- 在浏览器查看桌面端已经保存的历史，或用隔离 App Server 管理独立的项目会话。
- 从侧栏齿轮进入设置页，配置模型、思考强度、卡片拖动方式、地图配色和快捷追问词。设置页和顶部状态菜单都可切换同步或仅浏览。
- 调整工作区、会话和轮次详情三栏的宽度。悬停卡片可从外缘继续或分支，右键可标星、设置背景色和打开详情。轮次详情会显示已记录的模型与思考强度。
- Windows 本机 Codex 模式支持创建项目。连接的 App Server 控制当前轮次时，可以补充消息或停止生成。受支持的原生会话可在确认后删除。

| 模式 | 运行位置 | 会话行为 |
| --- | --- | --- |
| 演示 | 浏览器或 Windows 应用 | 使用内置虚构历史和模拟回复。 |
| 本机 Codex | Windows 应用 | 读取已保存的项目历史，通过本机 Codex App Server 执行受支持的操作。由地图发起的轮次使用只读文件权限。 |
| 桌面历史 | 浏览器 | 读取所选目录的已保存历史，并可在 Codex 打开原会话。受支持的分叉写入项目隔离区。 |
| 项目隔离 | 浏览器或 Windows 应用 | 使用项目内的 Codex 存储。发送消息需要配置模型和凭据。 |

## Windows 独立应用

便携版面向 **Windows x64**，随包提供 Electron。构建需要 Node.js、PowerShell 和 Windows 自带的 `curl.exe`、`tar.exe`。解压后的应用自带运行时。

```powershell
npm run build:windows
```

打开 `.runtime/dist/latest.json` 中记录的程序路径，或完整解压生成的 ZIP，然后运行 **Codex Synapse.exe**。切换新版前先退出旧窗口。使用原生接入时，选择 **本机 Codex 会话** 并选中项目。原生操作需要兼容的本机 Codex 安装，模型轮次使用其配置。

详见 [Windows 应用指南](./docs/windows-app.md)、[桌面接入指南](./docs/desktop-integration.md)和[数据与回退指南](./docs/codex-rollback.md)。

## 架构与目录

```mermaid
flowchart LR
    UI["浏览器或 Electron 渲染层"] --> HTTP["本地回环 Node.js 服务"]
    HTTP --> Map["会话投影、项目笔记与交接"]
    Map --> Settings["项目内地图状态"]
    HTTP --> Provider["演示、桌面或隔离会话提供者"]
    Provider --> Fixture["内置演示数据"]
    Provider --> Snapshot["只读 SQLite 快照"]
    Provider --> RPC["Codex App Server"]
```

服务端和 JSON-RPC 客户端使用 JavaScript ES 模块与 Node.js。Node.js 内置 SQLite 模块读取桌面历史快照。前端使用 DOM 卡片处理交互，使用 Canvas 2D 绘制连线，仅挂载视口附近的卡片，并按需读取完整轮次。Electron 为同一套本地界面提供 Windows 独立窗口。

| 路径 | 用途 |
| --- | --- |
| `server/` | 本地 HTTP API、会话提供者、图投影和项目状态 |
| `public/` | 会话地图和项目总览界面 |
| `desktop/` | Electron 窗口与 Windows 控件 |
| `scripts/` | 启动、Windows 构建和可选的本地插件打包 |
| `test/` | 核心测试、协议夹具、浏览器和 Windows 验收 |
| `docs/` | 使用指南、架构说明、路线图和截图 |

## 验证与局限

```sh
npm test
npm run test:browser
```

浏览器验收使用已安装的 Chromium、Chrome 或 Edge。必要时将 `SYNAPSE_BROWSER` 指向浏览器可执行文件。它覆盖浏览、分支、跨面板拖动和 825 轮合成历史。Codex App Server 测试使用项目内的独立存储和回环模型夹具，缺少兼容的 Codex CLI 时会跳过。在 Windows 构建完成后，可运行 `npm run test:windows` 验收打包界面。

Synapse 的界面服务监听 `127.0.0.1`。桌面接入依赖本机 Codex 的数据库结构和 App Server 协议。地图按原生会话和轮次 ID 刷新已保存的历史。同一轮次的双端实时控制需要共享 App Server 连接。独立 Codex 进程占用写入权时，可点「在 Codex 中打开」继续。Windows 便携程序目前未签名。计划中的工作见[实施路线](./docs/roadmap.md)，开发验证见[贡献指南](./CONTRIBUTING.md)。

## 许可证

本项目采用 [MIT 许可证](./LICENSE)。Windows 构建包含 Electron，并保留随附的许可证声明。

## 与 dsh-synapse 的关系

会话地图和按分支整理工作路线的思路受到 **liangmianya 创建的 [dsh-synapse](https://github.com/liangmianya/dsh-synapse)** 启发。两者共享的设计思路，是把会话轮次和实际分叉点画到地图上，由各自的原生系统保存会话。感谢原作的维护者与贡献者。Codex Synapse 是面向 OpenAI Codex 的独立实现，由本仓库单独维护。

| 对比维度 | dsh-synapse | Codex Synapse |
| --- | --- | --- |
| 宿主和启动方式 | DeepSeek Harness 插件。在 DSH 界面内打开地图，复用 DSH 自带的 Web 服务。 | 可作为 Windows x64 独立 Electron 应用运行，也可由本地 Node.js 服务提供浏览器地图。可选的 Codex 插件提供地图启动入口。 |
| 会话数据 | 接入 DSH 的 Host 和 Client 会话服务，以 DSH 原生会话为历史来源。 | 使用 Codex 原生会话与轮次 ID，通过只读 SQLite 快照读取已保存的历史，通过 Codex App Server 执行受支持的原生操作。隔离模式使用项目内单独的 Codex 存储。 |
| 地图与对话联动 | 在地图或 DSH 原生对话里切换会话时，两处同步当前会话。 | 地图定期读取 Codex 已保存的记录，包括在 Codex 里新增的轮次。点 **在 Codex 打开** 可跳到对应会话。Windows 本机 Codex 模式也可通过 App Server 新建或继续会话。 |
| 按轮次分叉 | 按 DSH 原生分叉点连接卡片，新分支归入 DSH 工作区。 | Windows 本机 Codex 模式通过 Codex App Server 从受支持的已完成轮次创建原生分支。浏览器桌面历史模式创建的分支保存在项目隔离区。 |
| 画布和阅读 | 支持画布导航、在卡片正文内选中文字，以及在侧栏查看完整回复和折叠的工具过程。 | 拖动画布或卡片正文可以平移，拖动手柄可以移动卡片。可在轮次详情中选中和引用文字，完整回复及工具输出按需加载。 |
| 追问与后续工作 | 支持继续追问、引用回复、编辑快捷补充词。归档状态和 DSH 侧栏共用。 | 项目总览支持记录决定、整理会话分组、跨分支汇总和编辑交接稿。Windows 本机 Codex 模式从地图发起的轮次使用只读文件权限。 |
| 上手条件 | 按 DSH 桌面或 Web profile 安装插件，再从 DSH 中打开地图。 | 有 Node.js 即可运行内置离线演示。使用原生会话功能时，运行 Windows 应用并连接兼容的本机 Codex。 |

dsh-synapse 的安装和功能见[上游 README](https://github.com/liangmianya/dsh-synapse#readme)，授权见上游的 [MIT 许可证](https://github.com/liangmianya/dsh-synapse/blob/main/LICENSE)。Codex Synapse 的接入方式见本项目的[桌面接入指南](./docs/desktop-integration.md)。
