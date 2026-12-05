# 本地私有分支：dsh-ide-bridge 0.5.6 → 私有维护

这个包不再是上游 `smynbnb/dsh-ide-bridge` 的 0.5.6 原样副本，而是**冻结在上游 0.5.6 之上的本地私有分支**。
profile 的依赖已经指向本目录（`file:C:/Users/aveng/.dsh/panel-patches/dsh-ide-bridge-package`），
不再从 GitHub release 拉取，也不随上游更新。

## 本分支改了什么

| 文件 | 改动 | 生效方式 |
|---|---|---|
| `dsh-plugin/index.js` | `resolveEntryUrl()`：DSH 0.2.3 删除了 `connection.authenticatedUrl`，改为 `ctx.emit('webserver/entry-url', origin, entries)` 收集 token 插件贡献的签名 URL；旧 API 优先，最后退回裸 origin | 重启桌面端 |
| `dsh-plugin/ui-server.js` | 新增 `GET/POST /api/ide/clipboard`（宿主读/写系统剪贴板，PowerShell STA）、`POST /api/ide/questions`（接管 `user-questions/request` waterfall），保留 `/api/ide/balance` | 重启桌面端 |
| `dsh-plugin/ui/index.html` | 面板页：附件栏（Ctrl+V/拖入/按钮）、历史图片缩略图、排队条（可插话/移除）、提问卡片、代码块复制、回到底部、可拖分隔条、输入框高度自适应、本会话金额；状态栏「↻ 重载」 | 面板 Reload Page |

IDE 侧 jar（`dsh-ide-bridge-idea-1.0.8.jar`）**没有改动、也不需要改**：它只读 `bridge.json`（schema 1）并在 JCEF 里加载 URL。

## 维护约定

1. **不跟上游**。上游若发布了新的兼容修复，手动对比后把改动搬进来，不要直接替换本目录。
2. 改完这里，同步 `profiles/<name>/node_modules/dsh-ide-bridge/dsh-plugin/` 下对应文件，并更新
   `@local/dsh-panel-guard` 的 `snapshots/`（否则守护插件会把改动写回旧版）。
3. 权威副本与恢复脚本在会话目录：
   `D:\dev\harness\sessions\2026-11-17-IDEA桥接面板粘贴图片与拖拽文件\`
   （`apply.ps1 -Check` 体检三文件：面板页、ui-server.js、index.js）。
4. `bridge.json` 写在 `%LOCALAPPDATA%\dsh-ide-bridge\`，日志同目录 `dsh-mcp.log`；
   插件写不出来时先看那里的 `[bridge]` 行。

## 上游发版时怎么合并

用 `merge-upstream.ps1`（在 `%USERPROFILE%\.dsh\panel-patches\`，会话目录与镜像各有一份副本）：

```powershell
# 有发布包文件（GitHub 打不开时先手动下载）
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\panel-patches\merge-upstream.ps1" `
  -Source 'D:\downloads\dsh-ide-bridge-0.6.0.tgz'

# 或者让脚本自己下载 release
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\panel-patches\merge-upstream.ps1" -Version 0.6.0
```

脚本只做机械部分，**不改本包**：

1. 解包到 `~\.dsh\panel-patches\upstream\<version>\`
2. 比对六个文件（`dsh-plugin/index.js`、`ui-server.js`、`ui/index.html`、`mcp-bridge.js`、`cordis.patch.yml`、`package.json`）
3. 不同的文件用 `git diff --no-index` 生成统一 diff（前缀 `private/` 与 `upstream/`；git 缺失时退化为行数摘要）
4. 报告写到 `upstream\<version>-diff.md`，末尾附合并检查单

然后人工判断：

- 只看前三个文件（我们改过的）的上游改动值不值得拿，**不要整文件覆盖**，否则本地功能（附件、剪贴板、提问卡片、0.2.3 兼容）会被冲掉；
- 搬完 → 同步 `profiles\*\node_modules\dsh-ide-bridge\dsh-plugin\` → 同步 `@local/dsh-panel-guard` 的 `snapshots\` → 跑 `apply.ps1 -Check`（三文件都要是「已是改造版」）→ 重启桌面端看 `bridge.json` 与 IDE 面板。

## 冻结上游版本

- 上游：`smynbnb/dsh-ide-bridge` v0.5.6（MIT）
- 冻结日期：2026-11-24
- 本分支适配的 DSH：`0.2.3-alpha.2`
