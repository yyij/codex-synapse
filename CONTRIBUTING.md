# Contributing to Codex Synapse

English and Chinese reports are welcome. Include the Synapse version, operating system, Node.js version, and mode (demo, native, desktop history, or isolated). For Codex integration issues, also include the Codex version and the exact error. Use demo data or a synthetic fixture for screenshots and reproduction steps. Keep authentication files, private session content, and local project data out of public reports.

Run these checks from the repository root:

```sh
npm test
npm run test:browser
```

The browser test uses an installed Chromium-family browser. Codex-dependent tests use a loopback model fixture and skip if the Codex CLI is missing. For Windows shell changes, build with `npm run build:windows` and then run `npm run test:windows`.

Keep the English and Chinese READMEs in sync when changing installation commands, behavior, or support boundaries. See the [Windows build guide](docs/windows-app.md) and [roadmap](docs/roadmap.md).

## 贡献说明

欢迎用中文或英文报告问题。请提供 Synapse 版本、操作系统、Node.js 版本和运行模式。Codex 接入问题还请注明 Codex 版本与报错。截图和复现步骤请使用演示数据或合成夹具。认证文件、私人会话和项目本地数据请留在本机。

提交改动前，请运行上面的核心测试和浏览器验收。修改 Windows 窗口时，再构建并运行打包验收。安装命令、行为或支持范围变更时，请同步更新中英文 README。
