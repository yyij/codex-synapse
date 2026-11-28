# Codex Synapse

本地 Codex 会话地图。按轮次阅读历史，在画布上查看分叉、整理分支重点并制作交接稿。

## 启动

需要 Node.js 22.19 或更高版本。Windows 下在项目目录执行：

```powershell
node server/main.mjs
```

打开 [本地会话地图](http://127.0.0.1:4317)。默认演示模式包含三条虚构会话，适合体验分叉、追问、归档、聚焦会话和跨分支交接。这些操作全部使用本地数据。

如果需要连接实际的 Codex App Server：

```powershell
node server/main.mjs isolated
```

隔离模式启动项目自己的 App Server。会话和认证目录在项目的 `.runtime/codex-home` 下，临时目录在 `.runtime/codex-tmp`。地图布局、分支锚点、重点和项目决定保存在 `.synapse`。隔离模式的模型发送必须显式配置，在配置前可以读取或创建无消息的会话。

如果需要查看个人桌面端已保存的会话，运行 `node server/main.mjs desktop`。默认读取与本项目工作目录匹配的本机会话。可用 `SYNAPSE_WORKSPACE` 指定另一个要查看的工作目录，或用 `SYNAPSE_DESKTOP_HOME` 指定明确的数据源目录。点原会话可跳回 Codex。支持本地历史的已完成轮次可以从画布创建隔离分支，隔离分支使用本项目作为运行目录。

## 当前版本

- 会话与分支图，查找、平移、缩放、拖拽定位、折叠和聚焦。
- 已确认轮次的分叉锚点。共享历史在地图上出现一次。
- 轮次和工具详情按需读取。分支有独立的重点预设及补充记录。
- 项目总览和单独的统筹对话，支持统计、跨分支汇总、可采纳的分组建议、带来源的决定和可编辑交接稿。
- 对所选回复片段进行显式跨分支引用。在详情面板可以复制隔离 Codex CLI 恢复命令。
- 项目隔离模式与桌面会话只读模式。详见回退指南。

## 验证

```powershell
node --test test/*.test.mjs
node test/browser.mjs
```

浏览器测试用本机 Chromium（Chrome 或 Edge），采用项目内临时配置和模拟会话。截图放在 `.runtime/qa`。原生协议测试在项目隔离区连接本地流式回复夹具。测试不调用在线模型。

[迭代记录](CHANGELOG.md) · [实施路线](docs/roadmap.md) · [Codex 接入与回退指南](docs/codex-rollback.md)
