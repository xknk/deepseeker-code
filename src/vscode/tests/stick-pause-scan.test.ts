/**
 * @file vscode/tests/stick-pause-scan.test.ts
 * @description 守门（2026-12-25 贴底跟随「轻微打架」治理，纯源码扫描）：
 *  流式期间用户在 100px 贴底阈值窗口内上滚会被下一次 flush 拉回底部（反复打架直到一次滚出窗口）。
 *  治理=wheel 上滚显式暂停跟随（stickPaused），回底部/发送/程序化落底解除。四条不变量钉死：
 *   1. wheel 上滚打暂停标（程序化 stickTo 只写 scrollTop 不产生 wheel——不会自触）；
 *   2. stickNow 必须【且】入 !state.stickPaused（暂停时一切自动落底停摆）；
 *   3. scroll 事件里回到底部即解除（否则暂停标记让后续发送的流式不再跟底）；
 *   4. scrollToBottom（程序化落底）解除（发送即落底 / replayDone 落底后跟随必须重新接管）。
 *
 *  运行：cd src/vscode && node --import tsx --import ../core/tests/ascii-stdout.mjs --test tests/stick-pause-scan.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
const rowsSrc = readFileSync(join(HERE, "..", "src", "webview", "rows.js"), "utf-8");
const stateSrc = readFileSync(join(HERE, "..", "src", "webview", "state.js"), "utf-8");

test("守门：wheel 上滚打 stickPaused 暂停标（打架治理）", () => {
    assert.ok(
        /addEventListener\("wheel", \(e\) => \{\s*if \(e\.deltaY < 0 && messagesEl\(\)\.scrollTop > 0\) state\.stickPaused = true;/.test(rowsSrc),
        "rows.js 须监听 #messages 的 wheel：deltaY<0 且 scrollTop>0 → stickPaused=true（用户显式停跟随；无滚动条时滚轮上滚不算意图，否则标记永无解除口）",
    );
    assert.ok(
        /stickPaused: false, \/\/ 用户上滚暂停跟随/.test(stateSrc),
        "state.js 须声明 stickPaused 字段（模块间共享的跟随暂停标记）",
    );
});

test("守门：stickNow 恒等入 !state.stickPaused（暂停时一切自动落底停摆）", () => {
    assert.ok(
        /const stickNow = \(\) => !state\.replaying && !state\.stickPaused && nearBottom\(\);/.test(rowsSrc),
        "stickNow 须校验 stickPaused——暂停期间任何 DOM 变更点不得自动落底",
    );
});

test("守门：回到底部即解除暂停（scroll 解除口）+ 程序化落底解除", () => {
    assert.ok(
        /if \(state\.stickPaused && movedDown && elNow\.scrollHeight - topNow - elNow\.clientHeight <= 2\) state\.stickPaused = false;/.test(rowsSrc),
        "scroll 解除口必须是「向下滚(movedDown) 且 距底≤2px」——nearBottom() 的 100px 窗与打架窗口同宽，会当场清掉 wheel 刚打的标（矩阵实锤）",
    );
    assert.ok(
        /const movedDown = topNow >= lastMsgsTop;/.test(rowsSrc),
        "解除口须带方向判定（movedDown，lastMsgsTop 前值对比）——纯「在底部」不含向下滚语义",
    );
    const scrollIdx = rowsSrc.indexOf('addEventListener("scroll"');
    const wheelIdx = rowsSrc.indexOf('addEventListener("wheel"');
    assert.ok(scrollIdx > 0 && wheelIdx > scrollIdx, "wheel 监听须挂在 scroll 监听之后（同模块注册区）");
    assert.ok(
        /const prev = el\.style\.scrollBehavior;/.test(rowsSrc),
        "scrollToBottom 瞬时跳底实现须在位（先测后改纪律的落底原语）",
    );
    assert.ok(
        rowsSrc.includes("state.stickPaused = false; // 程序化落底 = 跟随重新接管"),
        "scrollToBottom 须解除 stickPaused（发送即落底 / replayDone 落底后跟随重新接管）",
    );
});
