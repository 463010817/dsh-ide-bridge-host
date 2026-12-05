# dsh-ide-bridge（本地改造版）

> **English** — Local fork of [smynbnb/dsh-ide-bridge](https://github.com/smynbnb/dsh-ide-bridge)
> (MIT) for DeepSeek Harness 0.2.3+. This is the **DSH side** of the IDE bridge: the tool-window
> panel page, host HTTP/SSE routes (approvals, user questions, open-file), and the MCP relay client.
> Install with `dsh plugin --profile desktop add file:<repo>` then restart DSH; it writes
> `%LOCALAPPDATA%\dsh-ide-bridge\bridge.json` for the IDEA plugin to consume.
> The IDEA-side plugin lives in
> [dsh-idea-bridge-plugin](https://github.com/463010817/dsh-idea-bridge-plugin).

DeepSeek Harness 的 IDEA 工具窗口桥接插件（DSH 侧）。

IDEA 侧插件见 [`dsh-idea-bridge-plugin`](https://github.com/463010817/dsh-idea-bridge-plugin)。

本仓库是 [`smynbnb/dsh-ide-bridge`](https://github.com/smynbnb/dsh-ide-bridge) v0.5.6 的
**本地分支**，在 DSH 0.2.3 上修复兼容问题并做了大量面板改造，用于让 IDEA 工具窗口里的
DeepSeek Harness 面板更好用。

## 上游与致谢

- 上游项目：[smynbnb/dsh-ide-bridge](https://github.com/smynbnb/dsh-ide-bridge)
- 上游作者与 DeepSeek Harness 贡献者：**Thanks to smynbnb and the DeepSeek Harness
  contributors for the original bridge.**
- 上游许可：MIT（见 `LICENSE`），本仓库同样以 MIT 发布，保留原版权声明。

如果没有上游这个桥接插件，面板和 IDEA 之间的一切都无从谈起。

## 这个分支改了什么

完整清单见 [`LOCAL-CHANGES.md`](LOCAL-CHANGES.md)，摘要：

- **DSH 0.2.3 兼容**：`connection.authenticatedUrl` 被移除后，改从
  `webserver/entry-url` 事件收集签名地址，`bridge.json` 重新可用。
- **面板交互**：图片/文件粘贴与拖拽、`ask_user_question` 卡片、审批卡片、
  排队条、会话抽屉 + 多标签、运行状态（处理中/未读/已读）、余额与每轮费用。
- **审批归属**：面板在前台（有焦点）时才接管审批，失焦立刻交回桌面端。
- **性能**：按需渲染历史消息、流式长文本降级、Markdown 结果缓存、滚动贴底收敛。
- **文件引用跳转**：正文里的「文件:行号」可点击；配合同目录下的 `dsh-openfile`
  IDEA 插件可定位到行。

## 目录

```
cordis.patch.yml        DSH bundle 补丁清单（注册 index / mcp / ui 三条）
package.json            本地包描述（name: dsh-ide-bridge）
LICENSE                 MIT（保留上游版权）
LOCAL-CHANGES.md        改动清单
dsh-plugin/
  index.js              Host 插件：写 bridge.json、注册 IDE 项目（含 0.2.3 兼容修复）
  index.js.orig         上游原版，便于 diff
  mcp-bridge.js         IDE MCP 工具中转
  ui-server.js          面板 HTTP/SSE 服务（审批、提问、打开文件等路由）
  ui-server.js.orig     上游原版
  ui/index.html         面板页面（单文件 HTML/CSS/JS）
  ui/index.html.orig    上游原版
```

## 安装

在 DSH 的 profile 里以本地包安装（详见 `LOCAL-CHANGES.md` 顶部）：

```powershell
dsh plugin --profile desktop add file:/path/to/this/repo
```

安装后重启 DSH，`bridge.json` 会写到 `%LOCALAPPDATA%\dsh-ide-bridge\bridge.json`，
IDEA 侧的桥接插件读取它并加载面板。

## License

MIT。原版权声明：

```
Copyright (c) 2026 DeepSeek Harness contributors
```

本仓库的修改同样以 MIT 发布。
