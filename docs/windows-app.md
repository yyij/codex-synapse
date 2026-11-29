# Windows 独立应用

## 打开

解压整个 Windows x64 包，双击 **Codex Synapse.exe**。保留旁边的 DLL、`locales` 和 `resources`。从项目的发布目录打开会使用原项目数据。把便携目录移到别处后，窗口和项目数据会保存在便携目录中。

在 Codex 的 **Codex Synapse** 本地环境中，可用顶部操作 **打开 Synapse Windows 应用**。本项目的 Codex 对话也支持 `$synapse-map 打开 Windows 应用`。通过 ChatGPT Work 本地插件时，明确说「用独立 Windows 窗口打开 Synapse」。

## 使用

- 顶部工作区菜单可切换本机 Codex、演示及项目隔离来源，也可以从最近打开的工作区继续。
- `Ctrl+O` 打开 Windows 文件夹选择器。桌面来源按所选工作目录筛选已保存的 Codex 会话。
- `Ctrl+K` 或 `Ctrl+F` 聚焦地图搜索，`Ctrl+R` 刷新。
- 菜单内的 **窗口置顶** 适合和 Codex 并排使用。重开时恢复窗口大小、位置、来源和置顶状态。
- 点击 **在 Codex 打开** 会回到原桌面会话。地图创建的同源分支继续写入项目隔离区。
- 窗口在前台时每 4 秒检查 Codex 已保存的会话，切回窗口也会检查。正在搜索时仍可同步，查看旧轮次时可按 **查看最新一轮** 跳转。将鼠标移到 **桌面只读** 可看上次读取时间。同步会避开输入交接材料、拖动画布和选取回复等操作。

桌面和浏览器的同版本服务可以共享项目布局、分组和决定。升级时，建议先关闭此前启动的旧版网页服务，再在两种入口同时编辑同一份项目数据。

## 构建、验证与回退

```powershell
node scripts/build-windows.mjs
node test/windows-app.mjs
```

构建脚本固定 Electron 45.5.0 的 Windows x64 归档 SHA-256。可通过 `--archive <本地 ZIP>` 重用同一归档。最终路径和发布包校验值保存在 `.runtime/dist/latest.json`。应用随包带有 Node.js 和 Chromium，运行已解压的 exe 时无需额外安装它们。

应用把窗口设置、日志和浏览器组件缓存写入 `.runtime/windows-app`，地图数据继续使用 `.synapse`。退出会关闭本窗口启动的后端。需要回退时可打开此前解压的 v0.6.0 便携应用，或通过 Git 标签 `v0.6.0` 查看对应源码。个人 Codex 的配置与认证继续由 Codex 自身管理。

便携程序未另行做产品级代码签名或 Windows 安装注册。在 Windows Explorer 中启动时，按该电脑的应用安全设置处理。
