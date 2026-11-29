# Windows 与桌面接入

## 这台电脑的配置

- 安装了独立的 Node.js **24.22.3 LTS Windows x64**。目录为 `%LOCALAPPDATA%\Programs\NodeJS-24\node-v24.22.3-win-x64`，来源是 Node.js 官方 ZIP。安装前使用官方 SHA-256 核验归档。
- 在当前用户的 `HKCU\Environment\Path` 追加了这个目录，保留原始条目顺序和 `REG_EXPAND_SZ` 类型。使用系统和用户 PATH 重建了普通 PowerShell，确认 `node`、`npm.cmd` 和 `node:sqlite` 可用。已打开的终端需重新打开以获取新 PATH。
- 安装记录保存于项目内 `.runtime/windows-setup/node-path.json`。包含原始 PATH、追加的条目、安装目录和 SHA-256，按本地运行数据排除在 Git 之外。
- Codex 使用系统中已注册的 ChatGPT 桌面版 CLI。需要指定另一版本时，可在启动当前项目的终端设置 `SYNAPSE_CODEX`。个人 Codex 的安装、认证和全局配置保持原样。

[Node.js 官方发布文件](https://nodejs.org/download/release/v24.22.3/)

## Codex 的两个项目入口

1. 在 ChatGPT 桌面应用切换到 Codex，打开项目目录。在项目设置中选择 **Codex Synapse** 本地环境，使用顶部操作 **打开 Synapse 会话地图** 或 **打开 Synapse 演示**。项目的操作文件为 `.codex/environments/environment.toml`。
2. 在这个项目下的本机对话中输入 `$synapse-map 打开会话地图`。项目 skill 会运行同一启动器，并返回本机地址。

[Codex 本地环境](https://learn.chatgpt.com/docs/environments/local-environment) · [项目级 Skills](https://learn.chatgpt.com/docs/build-skills)

## ChatGPT Work 的可选入口

项目有一个本地插件，提供打开地图和查询状态两个工具。这台电脑上的插件包已经生成。重新克隆或移动项目目录后，可运行：

```powershell
node scripts/package-desktop-plugin.mjs
```

可以在地图的 **项目总览 → 桌面插件** 打开本地插件详情，或者在 ChatGPT 桌面端的插件目录中选择 **Synapse 本地插件**。安装 **Codex Synapse** 后，在本机 Work 对话中提及插件并说「打开会话地图」。在 Windows 上，插件默认打开项目已构建的独立应用（v0.6.0 起），也可以说「在浏览器打开会话地图」。如果插件目录暂未更新，可在结束其他工作后重新打开桌面应用。

插件安装和工具调用已通过本机 Codex App Server 在项目隔离配置中验证。在个人 Work 界面中启用由使用者在插件详情完成。Windows 应用的状态会报告当前版本和工作区，网页版入口会返回本机地址。会话正文留在本地画布，用户可以在交接界面显式复制需要的内容。

[本地插件目录](https://developers.openai.com/plugins/build/plugins#install-a-local-plugin-manually) · [桌面本地执行](https://developers.openai.com/plugins/deploy/desktop-only)

## 从地图交接回桌面

在项目总览生成或编辑交接稿，选择 **准备桌面交接 → 打开 Codex 草稿**。正文保存在项目内 `.synapse/handoffs`。Codex 草稿包含工作目录和文件位置，由用户审阅并发送。地图同时支持复制交接稿，以便在 ChatGPT Chat 或 Work 中使用。

桌面原会话通过 **在 Codex 打开** 回到原会话。Windows 独立应用的本机 Codex 来源可新建、接续和分叉原生会话。浏览器入口和项目隔离来源的派生会话保存在项目隔离区。地图在页面重新可见或获得焦点时检查已保存历史，正常阅读时保留定时刷新。

[桌面会话深链接](https://learn.chatgpt.com/docs/app/commands#deep-links)

## 回退

- 停止服务：在项目主目录运行 `node scripts/launcher.mjs stop --mode desktop`。如果用了其他模式或端口，传入对应的参数。启动器只停止带有自己控制凭据的服务。
- 撤销 Windows PATH 配置：运行 `pwsh -NoProfile -File scripts/setup-windows-node.ps1 -Action rollback-path`。脚本只移除本次追加的条目，保留后来添加的其他条目。Node 文件目录可以单独保留。
- 回退桌面入口：从个人桌面界面移除曾手动启用的 **Codex Synapse** 插件，并选择原来的本地环境。项目代码可切换到 `v0.4.0`。项目数据回退参见[Codex 接入与回退指南](codex-rollback.md)。
