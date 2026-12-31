---
name: release-build-pipeline
description: DeepSeeker-Code 发版打包全流程：版本号接续线上、vsce 打包坑、npm staged 需 2FA 批准、全局安装必须 --allow-scripts、禁删运行中扩展目录
type: project
---

# 发版打包流程（用户已明确：按此执行，不要再逐次询问）

## 1. 版本号：接续线上，绝不按本地跳跃
- **必须先查线上实际版本**，不要凭本地 package.json 推断：
  - vscode：marketplace extensionquery API（POST `https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery`，body `{"filters":[{"criteria":[{"filterType":7,"value":"deepseeker-code.deepseeker-code"}],"pageNumber":1,"pageSize":1}],"flags":914}`，headers `Accept: application/json;api-version=7.2-preview.1`）
  - cli：`curl -s https://registry.npmjs.org/deepseeker-code | grep -o '"latest":"[^"]*"'`
- 新版本 = 线上最新 + 1。本地若已有更高版本号但从未发布，**回退并入**，不要断层（2026-12-14 踩过：线上 1.0.83、本地跳到 1.0.85，实际应发 1.0.84）。
- **已发布版本号的内容不可改写**：若某版本已发但 CHANGELOG 里混入了未发布的改动，把未发布内容拆到新版本段（cli 1.0.82→1.0.83 就是这么拆的）。npm 同版本不能重发。

## 2. CHANGELOG
两侧都改：`src/vscode/CHANGELOG.md`（`## x.y.z` + 中文摘要）与 `src/cli/CHANGELOG.md`（`# Changelog` 下 `## x.y.z`）。

## 3. 构建（打包前必须 build！）
- cli：`cd src/cli && node build.mjs` → `dist/cli.mjs`
- vscode：`cd src/vscode && node build.mjs` → `dist/extension.js`
- **坑：`vsce package` 不会自动 build**，跳过 build 会打出旧代码的包（2026-12-14 踩过，装完 grep 不到新符号）。
- 每个包打完都要 grep 验证新代码在不在，必要时 `unzip -p xxx.vsix extension/dist/extension.js | grep -c <符号>` 验包内内容。

## 4. vscode 打包：node_modules 必须临时精简
- 现状：`src/vscode/node_modules` 有 241 个顶层包（混进 vsce 自己的依赖），`vsce package` 会因 `npm list --production` 报 `ELSPROBLEMS`（extraneous）直接失败。
- 正确做法：把 node_modules 移到 **src/vscode 之外**的临时位置（绝不能留在 src/vscode 内——vsce ls 会扫进包里并报 `not a file` / EISDIR），新建空 node_modules，只拷这 6 个运行时依赖：
  `vscode-ripgrep https-proxy-agent proxy-from-env agent-base debug ms`
- 打包：`/d/npm/node_global/vsce package`（全局 vsce 3.9.2）
- 打完恢复原 node_modules 并删临时目录。
- 产物：`src/vscode/deepseeker-code-<ver>.vsix`（约 4.16MB / 63 文件）。
- **只保留要上传的那一个 vsix**，旧包发布后即可删（线上 marketplace 可取回，无保留价值）。

## 5. 安装到本机（扩展实际位置不是默认目录）
- `VSCODE_EXTENSIONS=D:\catch\vscode\extensions`（环境变量指定，`~/.vscode/extensions` 不存在）
- 安装：`"D:/App/Microsoft VS Code/bin/code.cmd" --install-extension "src/vscode/deepseeker-code-<ver>.vsix" --force`
- **必须 Reload Window / 重启 VSCode 才生效**，且要主动提醒用户。
- ⚠️ 排查"改了代码没生效"时，先查这个目录里的实际版本，别假设跑的是最新源码。

### 🔴 删除扩展目录的严重坑（2026-12-14 踩过，导致 search_grep 当场崩）
- **绝不能删「当前正在运行」的那个版本目录**：会话内 `search_grep` 等工具依赖该目录下的 `node_modules/vscode-ripgrep/bin/rg.exe`，删掉立即报 `spawn ... rg.exe ENOENT`，且扩展的 skills/builtin 等磁盘资源全部失效。
- 清理旧版本目录前，先确认它**不是**当前扩展宿主正在跑的那个（对照 marketplace/已装列表与最近一次 install 的版本）。
- 若已误删：从新版本目录拷 `node_modules/vscode-ripgrep/bin/rg.exe` 回原路径可临时恢复该二进制，但其他文件无法恢复 → 只能 Reload 到新版本。

## 6. 提交推送
- `git add <具体文件>`（勿 `git add -A`，并行会话可能同仓）
- 推送必须走代理：`git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 push origin dev`
- `git_commit` 工具对长中文多行 message 可能失败，失败就用 `run_command git commit -m`。

## 7. npm 发布（cli）：staged 机制，必须用户批准
- 账号 token **只有暂存权限**：`npm publish` 会报 "This token can only publish to a staging area"。
- 正确命令：`cd src/cli && npm stage publish`（npm 12.0.2）→ 返回 staged id。
- 然后 `npm stage approve <id>` 需要 **2FA**：非交互终端里 npm 把认证 URL 打码成 `https://www.npmjs.com/auth/cli/***`，agent 拿不到。
- **结论：这一步只能请用户在自己终端执行 `npm stage approve <id>`**，agent 负责核验 registry latest。
- 历史遗留：可能有旧版本 staged 未批（如 1.0.81），不批不影响，新版本直接成 latest。

## 8. 更新本机全局 cli（发版后必做）
```
npm install -g deepseeker-code@latest --allow-scripts=vscode-ripgrep
```
- **`--allow-scripts=vscode-ripgrep` 不可省**：npm 12 默认拦截 postinstall，不加则 ripgrep 二进制不下载 → cli 的 search_grep 直接不可用（只报一句 warning，容易漏看）。
- 装完必须验三样：`deepseeker-code --version`、`npm ls -g --depth=0 | grep deepseeker`、`ls node_modules/vscode-ripgrep/bin/rg.exe`。
- 注意 registry 传播延迟：刚 approve 完立刻 install 可能仍装到旧版，重装一次即可。

## 9. 等发布结果的正确姿势
- `run_in_background` 的后台任务**不会自动唤醒 agent**，返回 running 就收手会导致"说好等 10 分钟却直接结束"（2026-12-14 用户当场指出）。
- 前台轮询循环会被系统判定超时自动转后台 → 之后必须自己反复 `get_background_output(wait_seconds≤90)` 直到 exited，不要中途结束回合。
- 用户说"不用等了/好了我告诉你"时，立即停轮询（stop_background_task）并交出当前进度表。
