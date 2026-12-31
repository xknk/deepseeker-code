---
name: ci-windows-crlf-scan-gate-pitfall
description: 本仓源码扫描守门测试（readFileSync 读源文件做正则锚点）必须先把 \r\n 归一化成 \n——GitHub CI windows runner 工作副本是 CRLF，本地是 LF，本地绿 CI 挂
type: feedback
---

2026-12-28 实锤：新增的 src/vscode/tests/thinking-stream-no-flicker-scan.test.ts 本地 LF 全绿，推上去 CI guard（windows-latest）挂第 3 例「rows.js 须存在 buildRowEl 的 thinking 分支」——正则 `/case "thinking": \{[\s\S]*?break;\n    \}/` 里锚点是 `\n`，runner checkout 把 rows.js 写成 CRLF 导致失配（本地 core.autocrlf 使工作副本 LF/CRLF 混杂，本地未暴露）。

做法：纯源码扫描型守门测试，`readFileSync(...).replace(/\r\n/g, "\n")` 后再正则匹配；别只依赖本地绿。

排障链路：gh run list → gh run view <id> --log-failed → gh run download <id> -n test-output -D /tmp/ciout（artifact 有完整 TAP，grep "^not ok"）。
