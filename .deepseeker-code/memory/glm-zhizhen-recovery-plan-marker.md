---
name: glm-zhizhen-recovery-plan-marker
description: 2026-12-28 思考流式闪屏已直接解决（rows.js patchThinkingRow 定点更新，守门 3 例）；glm 恢复后无需再排此项；glm 当时曾不可用
type: project
---

2026-12-28 用户反馈 VSCode webview 展开思考块流式刷新闪屏，先要求挂账→当日改问「好解决就直接解决」，已修：`src/vscode/src/webview/rows.js` 新增 `patchThinkingRow`（flush 只改 .think-body textContent + .think-head-label，不再 60ms rebuildRow 重播 thinkIn 动画）；守门 `src/vscode/tests/thinking-stream-no-flicker-scan.test.ts` 3 例。后续路线 #21 已标「当日已解决」。glm（智谱）12-28 曾不可用，但该项不再等待 glm。
