---
name: core-package-test-missing-ascii-preload
description: src/core/package.json 的 test 脚本缺 --import ./tests/ascii-stdout.mjs，导致 node:test v22 帧管道偶发挂整文件；根 package.json 有预载
type: project
---

根 `package.json` 的 test 脚本是：
`cd src/core && node --import tsx --import ./tests/ascii-stdout.mjs --test tests/*.test.ts && ...`

但 `src/core/package.json` 自己的 test 脚本是：
`node --import tsx --test tests/*.test.ts` —— **没有 ascii-stdout 预载**。

后果（2026-11-09 实测）：在 src/core 下跑 `npm test` 会出现随机整文件失败，错误统一为
`uncaughtException: Unable to deserialize cloned data due to invalid or unsupported version.`（node:test runner IPC 帧损坏，nodejs/node#64061）。同一份代码三次运行总数各不相同（1022 / 1042 / 1057），失败文件名每次不同；加上 `--import ./tests/ascii-stdout.mjs` 后 1057 个测试全过。

结论：判定 core 单测是否真红，必须以带预载的命令为准（或直接用根 `npm test`）；`cd src/core && npm test` 的红色结果不可信。
