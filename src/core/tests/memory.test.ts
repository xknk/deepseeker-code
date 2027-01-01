/**
 * @file tests/memory.test.ts
 * @description 持久记忆系统单测（memory/loader.ts + registry.ts + inject.ts + tool/registry/memory.ts）。
 *  覆盖：loader 校验矩阵与 project>global 覆盖、registry 索引格式逐字节钉死（软契约：格式漂移=破前缀缓存）、
 *  inject fence 幂等与会话首锁、memory_save/read/list/delete 校验/落盘/注册表同步与往返保真、
 *  生命周期治理三件套（#9：delete 升 MUTATION / 条数与索引字节上限 / last-used 使用画像）。
 *
 *  隔离（同 usage-log.test.ts 惯例）：DEEPSEEK_CODE_DATA_DIR + chdir 都必须在动态 import 前就位——
 *  GLOBAL_MEMORY_DIR 与 project 源目录都是模块加载期常量。真实 ~/.deepseeker-code 与仓库 cwd 全程不被触碰。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type { MemoryManifest } from "@/memory/registry.ts"; // 纯类型导入（编译期擦除）——不影响上面 env 前置顺序
import type { ToolExecuteResult } from "@/tool/type.ts";

const TMP_ROOT = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-memory-"));
const ORIG_CWD = process.cwd();
process.env.DEEPSEEKER_CODE_DATA_DIR = path.join(TMP_ROOT, "data");
process.chdir(TMP_ROOT); // project 源 = <TMP_ROOT>/.deepseeker-code/memory

const { GLOBAL_MEMORY_DIR, loadMemories, initMemories } = await import("@/memory/loader.ts");
const { registerMemory, getMemory, unregisterMemory, clearMemories, getMemoryIndex } = await import("@/memory/registry.ts");
const { injectMemory, clearMemorySnapshot } = await import("@/memory/inject.ts");
const { getMemoryUsage } = await import("@/memory/usage.ts");
const { memoryTools, MEMORY_LIMITS } = await import("@/tool/registry/memory.ts");
const { ToolSafetyLevel } = await import("@/tool/type.ts");

const PROJECT_DIR = path.join(TMP_ROOT, ".deepseeker-code", "memory");

/** 直写磁盘的记忆 .md（绕过工具，测 loader 视角）。type 省略时不含该行（测缺省值）。 */
const md = (name: string, description: string, body: string, type?: string) =>
    `---\nname: ${name}\ndescription: ${description}${type ? `\ntype: ${type}` : ""}\n---\n\n${body}\n`;

const writeFile = async (dir: string, name: string, raw: string): Promise<void> => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${name}.md`), raw, "utf-8");
};

/** 测试间归零：清注册表 + 删两源目录（各 it 首行调用，互不渗漏）。 */
const resetState = async (): Promise<void> => {
    clearMemories();
    await fs.rm(GLOBAL_MEMORY_DIR, { recursive: true, force: true });
    await fs.rm(PROJECT_DIR, { recursive: true, force: true });
};

/** 取工具 execute 句柄（CustomTool 接口宽松包装，单测直接断言 string）。 */
const exec = (name: string) => {
    const t = (memoryTools as any[]).find((x) => x.function.name === name);
    if (!t) throw new Error(`tool not found: ${name}`);
    return (args?: any): Promise<string | ToolExecuteResult> => (t.function as any).execute(args);
};
const save = exec("memory_save");
const memRead = exec("memory_read");
const memList = exec("memory_list");
const memDelete = exec("memory_delete");

/** 构造注册表条目（registry/inject 测试不落盘，file 为哑值）。 */
const reg = (over: Partial<MemoryManifest> = {}): MemoryManifest => ({
    name: "x", description: "d", type: "user", body: "b", source: "global", file: "f", ...over,
});

const mkMsg = (): any[] => [{ role: "system", content: "BASE" }];

after(async () => {
    process.chdir(ORIG_CWD); // Windows 删不掉进程 cwd 所在目录（EBUSY），先切回
    await fs.rm(TMP_ROOT, { recursive: true, force: true }).catch(() => {}); // best-effort：AV 锁等瞬态失败不红测试
});

describe("loader：扫描与校验矩阵", () => {
    it("合法记忆全字段加载；type 缺省 reference", async () => {
        await resetState();
        await writeFile(GLOBAL_MEMORY_DIR, "typed", md("typed", "带类别", "正文A", "user"));
        await writeFile(GLOBAL_MEMORY_DIR, "untyped", md("untyped", "无类别", "正文B"));
        assert.equal(await loadMemories(true), 2);
        const typed = getMemory("typed")!;
        assert.equal(typed.description, "带类别");
        assert.equal(typed.type, "user");
        assert.equal(typed.body, "正文A");
        assert.equal(typed.source, "global");
        assert.equal(typed.file, path.join(GLOBAL_MEMORY_DIR, "typed.md"));
        assert.equal(getMemory("untyped")!.type, "reference", "type 缺省 reference");
    });

    it("project>global 同名覆盖（正文取 project 版）", async () => {
        await resetState();
        await writeFile(GLOBAL_MEMORY_DIR, "shared", md("shared", "全局版", "全局正文"));
        await writeFile(PROJECT_DIR, "shared", md("shared", "项目版", "项目正文", "project"));
        await writeFile(PROJECT_DIR, "only-proj", md("only-proj", "仅项目", "项目正文2", "project"));
        await loadMemories(true);
        const shared = getMemory("shared")!;
        assert.equal(shared.source, "project", "同名 project 覆盖 global");
        assert.equal(shared.body, "项目正文");
        assert.equal(getMemory("only-proj")!.source, "project");
    });

    it("非法文件逐项跳过（单项失败隔离，不炸整批）", async () => {
        await resetState();
        const cases: [string, string][] = [
            ["no-fence", `直接正文，无 frontmatter\n`],
            ["unclosed", `---\nname: unclosed\ndescription: d\n\nfrontmatter 未闭合\n`],
            ["no-name", `---\ndescription: 缺 name\n---\n\n正文\n`],
            ["no-desc", `---\nname: no-desc\n---\n\n正文\n`],
            ["bad-name-upper", `---\nname: BadName\ndescription: 大写非法\n---\n\n正文\n`],
            ["bad-name-underscore", `---\nname: bad_name\ndescription: 下划线非法\n---\n\n正文\n`],
            ["empty-body", `---\nname: empty-body\ndescription: 空正文\n---\n\n   \n`],
            ["bad-type", `---\nname: bad-type\ndescription: 非法类别\ntype: diary\n---\n\n正文\n`],
        ];
        for (const [name, raw] of cases) await writeFile(GLOBAL_MEMORY_DIR, name, raw);
        await writeFile(GLOBAL_MEMORY_DIR, "good-among-bad", md("good-among-bad", "坏堆里的好蛋", "正文"));
        assert.equal(await loadMemories(true), 1, "只加载唯一合法项");
        assert.ok(getMemory("good-among-bad"));
    });

    it("两源目录均不存在 → 0 条不炸", async () => {
        await resetState();
        assert.equal(await loadMemories(true), 0);
    });

    it("干净重载：磁盘删除后注册表无残留", async () => {
        await resetState();
        await writeFile(GLOBAL_MEMORY_DIR, "gone-later", md("gone-later", "将被删", "正文"));
        await loadMemories(true);
        assert.ok(getMemory("gone-later"));
        await fs.unlink(path.join(GLOBAL_MEMORY_DIR, "gone-later.md"));
        await loadMemories(true);
        assert.equal(getMemory("gone-later"), undefined, "重载后不留注册表残影");
    });

    it("initMemories(includeProject=false) → 跳过项目源（未信任闸门）", async () => {
        await resetState();
        await writeFile(GLOBAL_MEMORY_DIR, "g1", md("g1", "全局", "正文"));
        await writeFile(PROJECT_DIR, "p1", md("p1", "项目", "正文"));
        await initMemories(false);
        assert.ok(getMemory("g1"));
        assert.equal(getMemory("p1"), undefined, "未信任 → 项目记忆不加载");
    });
});

describe("registry：索引格式与注销", () => {
    it("getMemoryIndex 无记忆 → null", () => {
        clearMemories();
        assert.equal(getMemoryIndex(), null);
    });

    it("索引格式逐字节钉死 + name 排序（格式漂移=破前缀缓存的软契约）", () => {
        clearMemories();
        registerMemory(reg({ name: "zeta", description: "后注册但排后", type: "project" }));
        registerMemory(reg({ name: "alpha", description: "先注册但排前", type: "user" }));
        assert.equal(
            getMemoryIndex(),
            "- **alpha** (user) — 先注册但排前\n- **zeta** (project) — 后注册但排后",
        );
    });

    it("同名后注册覆盖先注册", () => {
        clearMemories();
        registerMemory(reg({ name: "dup", description: "旧", body: "旧正文" }));
        registerMemory(reg({ name: "dup", description: "新", body: "新正文" }));
        assert.equal(getMemory("dup")!.body, "新正文");
    });

    it("unregisterMemory：只注销目标、其余保留、未知名返回 false", () => {
        clearMemories();
        registerMemory(reg({ name: "a" }));
        registerMemory(reg({ name: "b" }));
        assert.equal(unregisterMemory("a"), true);
        assert.equal(getMemory("a"), undefined);
        assert.ok(getMemory("b"), "其余记忆保留");
        assert.equal(unregisterMemory("nope"), false);
    });
});

describe("inject：fence 语义（保 DeepSeek 前缀缓存）", () => {
    it("注入【记忆索引】标记与索引行；原 system 内容保留在前", () => {
        clearMemories();
        registerMemory(reg({ name: "m1", description: "第一条" }));
        const m = mkMsg();
        injectMemory(m);
        assert.ok(m[0].content.startsWith("BASE"), "原内容在前");
        assert.ok(m[0].content.includes("【记忆索引】"), "含标记");
        assert.ok(m[0].content.includes("- **m1** (user) — 第一条"), "含索引行");
    });

    it("幂等：同数组重复注入 → 逐字节不变", () => {
        clearMemories();
        registerMemory(reg({ name: "m1", description: "第一条" }));
        const m = mkMsg();
        injectMemory(m);
        const once = m[0].content;
        injectMemory(m);
        assert.equal(m[0].content, once, "重复注入字节稳定");
    });

    it("优先级显式声明：尾注含「以记忆为准」与完整例外清单（含审批约定）", () => {
        clearMemories();
        registerMemory(reg({ name: "m1", description: "第一条" }));
        const m = mkMsg();
        injectMemory(m);
        const content = m[0].content;
        assert.ok(content.includes("以记忆为准"), "应声明记忆优先级（冲突时以记忆为准）");
        // 例外清单漏一项（尤其审批约定）会被模型当成放行口——记忆块在 system prompt 最末、recency 最强
        for (const item of ["安全门禁", "审批约定", "工具使用协议"]) {
            assert.ok(content.includes(item), `例外清单缺「${item}」`);
        }
    });

    it("no-op：无记忆不动 system prompt", () => {
        clearMemories();
        const m = mkMsg();
        injectMemory(m);
        assert.equal(m[0].content, "BASE");
    });

    it("会话首锁：注册表变化后同数组字节不变；下轮重建（新数组）生效", async () => {
        await resetState();
        registerMemory(reg({ name: "old-mem", description: "旧记忆" }));
        const m = mkMsg();
        injectMemory(m);
        const once = m[0].content;
        await save({ name: "new-mem", description: "新记忆", body: "正文" }); // 注册表即时变化
        injectMemory(m);
        assert.equal(m[0].content, once, "同数组锁定不重写（缓存安全）");
        assert.ok(!m[0].content.includes("**new-mem**"), "新记忆不混入当前 run");
        const m2 = mkMsg(); // 模拟下轮 buildContextMessages 全新重建
        injectMemory(m2);
        assert.ok(m2[0].content.includes("- **new-mem** (reference) — 新记忆"), "下轮重建新索引生效");
    });
});

describe("inject：M2 会话级快照冻结（缓存塌方治理，2026-11-04）", () => {
    it("契约①：同会话跨 run 二次注入逐字节恒等——注册表中途变化也不改写 message[0]", async () => {
        await resetState();
        registerMemory(reg({ name: "old-mem", description: "旧记忆" }));
        const m1 = mkMsg();
        injectMemory(m1, "m2-sess-A"); // 首次注入：定格当前索引
        const frozen = m1[0].content;
        await save({ name: "new-mem", description: "会话中途新写的记忆", body: "正文" }); // 注册表即时变化
        const m2 = mkMsg(); // 模拟下轮 buildContextMessages 全新重建（新数组）
        injectMemory(m2, "m2-sess-A");
        assert.equal(m2[0].content, frozen, "同会话下轮重建字节恒定（前缀缓存不被中途写记忆击穿）");
        assert.ok(!m2[0].content.includes("**new-mem**"), "新记忆不混入当前会话");
    });

    it("契约②：新会话拿新索引——冻结不跨会话泄漏", async () => {
        // 沿用上一用例的注册表态（old-mem + new-mem 都在）：新 sessionId 重新实时读
        const m3 = mkMsg();
        injectMemory(m3, "m2-sess-B");
        assert.ok(m3[0].content.includes("- **new-mem** (reference) — 会话中途新写的记忆"), "新会话看到新记忆");
        assert.ok(m3[0].content.includes("- **old-mem** (user) — 旧记忆"), "既有记忆照常在索引");
    });

    it("null 快照同样冻结：首注入时无记忆 → 中途保存 → 同会话仍不注入", async () => {
        await resetState();
        const m1 = mkMsg();
        injectMemory(m1, "m2-sess-C");
        assert.equal(m1[0].content, "BASE", "无记忆不注入");
        await save({ name: "later-mem", description: "中途新增", body: "b" });
        const m2 = mkMsg();
        injectMemory(m2, "m2-sess-C");
        assert.equal(m2[0].content, "BASE", "「无记忆」态也是定格态（中途写记忆不改写 message[0]）");
        clearMemorySnapshot("m2-sess-C");
        const m3 = mkMsg();
        injectMemory(m3, "m2-sess-C");
        assert.ok(m3[0].content.includes("**later-mem**"), "clearMemorySnapshot 释放后同会话重新实时读");
    });

    it("clearMemorySnapshot：释放后同 sessionId 重新实时读（serve SessionEnd 清理路径的语义契约）", async () => {
        await resetState();
        registerMemory(reg({ name: "snap-x", description: "快照前的记忆" }));
        const m1 = mkMsg();
        injectMemory(m1, "m2-sess-D");
        const frozen = m1[0].content;
        registerMemory(reg({ name: "snap-y", description: "快照后的记忆" }));
        const m2 = mkMsg();
        injectMemory(m2, "m2-sess-D");
        assert.equal(m2[0].content, frozen, "未释放前维持冻结");
        clearMemorySnapshot("m2-sess-D");
        const m3 = mkMsg();
        injectMemory(m3, "m2-sess-D");
        assert.ok(m3[0].content.includes("**snap-y**"), "释放后重新实时读（等效新会话）");
    });
});

describe("memory_* 工具：校验、落盘与注册表同步", () => {
    it("save 默认全局源：落盘格式逐字节钉死 + 即时注册", async () => {
        await resetState();
        const out = await save({ name: "tool-saved", description: "一句话", body: "多行\n正文" });
        assert.equal(out, `✅ 已保存记忆 **tool-saved**（reference，全局源）→ ${path.join(GLOBAL_MEMORY_DIR, "tool-saved.md")}`);
        const raw = await fs.readFile(path.join(GLOBAL_MEMORY_DIR, "tool-saved.md"), "utf-8");
        assert.equal(raw, "---\nname: tool-saved\ndescription: 一句话\ntype: reference\n---\n\n多行\n正文\n");
        const m = getMemory("tool-saved")!;
        assert.equal(m.source, "global");
        assert.equal(m.body, "多行\n正文", "注册表正文 trim 后保真");
    });

    it("save project=true → 项目源", async () => {
        await resetState();
        const out = await save({ name: "proj-mem", description: "项目记忆", body: "b", type: "project", project: true });
        assert.ok(typeof out === "string" && out.includes("（project，项目源）"), typeof out === "string" ? out : out.content);
        const raw = await fs.readFile(path.join(PROJECT_DIR, "proj-mem.md"), "utf-8");
        assert.ok(raw.includes("type: project"));
        assert.equal(getMemory("proj-mem")!.source, "project");
    });

    it("save 同名覆盖：文件与注册表都更新", async () => {
        await resetState();
        await save({ name: "dup", description: "旧描述", body: "旧正文" });
        await save({ name: "dup", description: "新描述", body: "新正文", type: "feedback" });
        const raw = await fs.readFile(path.join(GLOBAL_MEMORY_DIR, "dup.md"), "utf-8");
        assert.ok(raw.includes("description: 新描述") && raw.includes("新正文"));
        const m = getMemory("dup")!;
        assert.equal(m.description, "新描述");
        assert.equal(m.type, "feedback");
    });

    it("save 校验拒绝：name 非法 / description 空 / body 空 / type 非法 / body 超 64KB / description 超长", async () => {
        await resetState();
        const outs = [
            await save({ name: "Bad_Name", description: "d", body: "b" }),
            await save({ name: "ok-name-1", description: "", body: "b" }),
            await save({ name: "ok-name-2", description: "d", body: "   " }),
            await save({ name: "ok-name-3", description: "d", body: "b", type: "diary" }),
            await save({ name: "ok-name-4", description: "d", body: "x".repeat(64 * 1024 + 1) }),
            await save({ name: "ok-name-5", description: "x".repeat(201), body: "b" }),
        ];
        for (const o of outs) {
            assert.ok(typeof o !== "string" && o.status === "failed" && o.content.startsWith("❌"), `应拒绝：${typeof o !== "string" ? o.content : o}`);
        }
        assert.match(typeof outs[5] !== "string" ? outs[5].content : String(outs[5]), /description 超过 200 字符上限/);
        const leftover = await fs.readdir(GLOBAL_MEMORY_DIR).catch(() => [] as string[]); // 目录可不存在（全拒则无人 mkdir）
        assert.equal(leftover.length, 0, "拒绝项零落盘");
        assert.equal(getMemory("ok-name-1"), undefined, "拒绝项不进注册表");
    });

    it("save description 带换行 → 压平为空格（frontmatter 单行红线）", async () => {
        await resetState();
        await save({ name: "multiline-desc", description: "第一行\n第二行", body: "b" });
        const raw = await fs.readFile(path.join(GLOBAL_MEMORY_DIR, "multiline-desc.md"), "utf-8");
        assert.match(raw, /^description: 第一行 第二行$/m, "换行压平、单行保留");
        assert.equal(getMemory("multiline-desc")!.description, "第一行 第二行");
    });

    it("read：命中返回全文；未命中提示 memory_list", async () => {
        await resetState();
        await save({ name: "readable", description: "d", body: "完整\n正文", type: "user" });
        assert.equal(await memRead({ name: "readable" }), "## readable（user）\n\n完整\n正文");
        const miss = await memRead({ name: "nope" });
        assert.ok(typeof miss !== "string" && miss.status === "failed" && miss.content.startsWith("❌") && miss.content.includes("memory_list"), typeof miss !== "string" ? miss.content : String(miss));
    });

    it("list：计数头 + 排序行；空 → 暂无记忆", async () => {
        await resetState();
        assert.equal(await memList(), "（暂无记忆）");
        await save({ name: "zz", description: "后", body: "b" });
        await save({ name: "aa", description: "前", body: "b", type: "feedback" });
        assert.equal(
            await memList(),
            "共 2 条记忆：\n- **aa** (feedback) — 前\n- **zz** (reference) — 后",
        );
    });

    it("delete：删文件 + 注销注册表；重复删 → 失败", async () => {
        await resetState();
        await save({ name: "doomed", description: "d", body: "b" });
        const out = await memDelete({ name: "doomed" });
        assert.ok(typeof out === "string" && out.startsWith("✅"), typeof out === "string" ? out : out.content);
        await assert.rejects(() => fs.readFile(path.join(GLOBAL_MEMORY_DIR, "doomed.md"), "utf-8"));
        assert.equal(getMemory("doomed"), undefined);
        const again = await memDelete({ name: "doomed" });
        assert.ok(typeof again !== "string" && again.status === "failed" && again.content.startsWith("❌"), typeof again !== "string" ? again.content : String(again));
    });

    it("落盘保真：save 后重扫（loadMemories）字段一致", async () => {
        await resetState();
        await save({ name: "roundtrip", description: "往返描述", body: "往返\n正文", type: "feedback", project: true });
        await loadMemories(true); // 从磁盘全新扫描（清注册表重灌）
        const m = getMemory("roundtrip")!;
        assert.equal(m.description, "往返描述");
        assert.equal(m.body, "往返\n正文");
        assert.equal(m.type, "feedback");
        assert.equal(m.source, "project");
        assert.equal(m.file, path.join(PROJECT_DIR, "roundtrip.md"));
    });
});

describe("记忆生命周期治理（#9，2026-09-16）", () => {
    it("① memory_delete / memory_save 升 MUTATION 审批：safetyLevel/requireApproval/primaryArg 三声明齐备", () => {
        const del = (memoryTools as any[]).find((x) => x.function.name === "memory_delete")!;
        assert.equal(del.function.safetyLevel, ToolSafetyLevel.MUTATION, "删除跨会话记忆必须人工审批");
        assert.equal(del.function.primaryArg, "name", "allow-always 落精确名作用域规则");
        assert.equal(del.function.autoApproval, undefined, "未声明分类器作用域 → 恒转人工（fail-closed）");
        const detail = (del.function.requireApproval as (a: any) => string)({ name: "some-mem" });
        assert.match(detail, /some-mem/);
        // ★ P0-A（评审修复批 2026-11-19）：save 亦升 MUTATION——save 恰是注入面（跨会话持久提示词注入），
        //   与 delete 同款 allow-always 一次性授权机制；read/list 纯读免审。
        const save2 = (memoryTools as any[]).find((x) => x.function.name === "memory_save")!;
        assert.equal(save2.function.safetyLevel, ToolSafetyLevel.MUTATION, "保存跨会话记忆必须人工审批（allow-always 一次授权后零摩擦）");
        assert.equal(save2.function.primaryArg, "name", "allow-always 落精确名作用域规则");
        assert.equal(save2.function.autoApproval, undefined, "未声明分类器作用域 → 恒转人工（fail-closed）");
        for (const n of ["memory_read", "memory_list"]) {
            const t = (memoryTools as any[]).find((x) => x.function.name === n)!;
            assert.equal(t.function.safetyLevel, ToolSafetyLevel.SAFE, `${n} 保持 SAFE（纯读）`);
        }
    });

    it("② 条数上限：新增到顶拒绝并引导治理；覆盖不占名额、删除后可再存", async () => {
        await resetState();
        const orig = MEMORY_LIMITS.maxCount;
        MEMORY_LIMITS.maxCount = 3;
        try {
            for (const n of ["m1", "m2", "m3"]) {
                assert.ok(typeof await save({ name: n, description: `第${n}`, body: "b" }) === "string", n);
            }
            const over = await save({ name: "m4", description: "超员", body: "b" });
            assert.ok(typeof over !== "string" && over.status === "failed" && /条数已达上限 3/.test(over.content), typeof over !== "string" ? over.content : String(over));
            assert.ok(/memory_list|memory_delete/.test((over as any).content), "拒绝文案引导治理路径");
            // 覆盖同名不占新名额
            assert.ok(typeof await save({ name: "m3", description: "覆盖版", body: "b2" }) === "string");
            // 删除一个后名额释放
            await memDelete({ name: "m1" });
            assert.ok(typeof await save({ name: "m4", description: "补位", body: "b" }) === "string");
        } finally {
            MEMORY_LIMITS.maxCount = orig;
        }
    });

    it("② 索引字节上限：净增超限拒绝；净缩覆盖恒放行（只防增长不阻收缩）", async () => {
        await resetState();
        const orig = MEMORY_LIMITS.maxIndexBytes;
        MEMORY_LIMITS.maxIndexBytes = 120;
        try {
            assert.ok(typeof await save({ name: "small", description: "短", body: "b" }) === "string");
            // 200 字符 CJK description ≈ 600+ 字节索引行 → 超 120 字节闸
            const over = await save({ name: "big", description: "长".repeat(200), body: "b" });
            assert.ok(typeof over !== "string" && over.status === "failed" && /字节上限/.test(over.content), typeof over !== "string" ? over.content : String(over));
            assert.equal(getMemory("big"), undefined, "拒绝项不进注册表");
            // 净缩覆盖：把已有条目 description 改短——delta<0，即便仍高于上限也放行（以缩治胀不被阻）
            MEMORY_LIMITS.maxIndexBytes = 1;
            assert.ok(typeof await save({ name: "small", description: "a", body: "b2" }) === "string");
            assert.equal(getMemory("small")!.description, "a");
        } finally {
            MEMORY_LIMITS.maxIndexBytes = orig;
        }
    });

    it("③ last-used：save 触碰、read 计数；.usage.json 不进注册表", async () => {
        await resetState();
        await save({ name: "used", description: "画像", body: "b" });
        const afterSave = await getMemoryUsage();
        assert.ok(afterSave["used"]?.lastUsed, "save 触碰 lastUsed（淘汰参考）");
        assert.equal(afterSave["used"]?.reads, 0);
        await memRead({ name: "used" });
        await memRead({ name: "used" });
        const afterRead = await getMemoryUsage();
        assert.equal(afterRead["used"]?.reads, 2, "read 累计计数");
        assert.ok(new Date(afterRead["used"]!.lastUsed) >= new Date(afterSave["used"]!.lastUsed));
        // .usage.json 与记忆 .md 同目录，但 loader 只收 *.md——不进注册表、不占索引
        const n = await loadMemories(true);
        assert.equal(n, 1, "画像文件不被当作记忆加载");
        assert.equal(getMemoryIndex(), "- **used** (reference) — 画像");
    });
});

// ==================== ★ #28 卡 4b（2026-12-31）：memory_delete scope 与审批路径 ====================
//
// 修前：两源同名（project 覆盖 global）时删除只按注册表单一 file 落盘，另一份同名文件残留且
// 在册条目消失（幸存者本进程内不可读）；审批卡不含路径——「删的是哪个文件」弹窗里看不到。
// 修后：加 scope 参数（两源同名时必传）；审批文案带将删路径；定向删后幸存者重注册进运行时注册表。
const 记忆路径转义 = (p: string): string => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("memory_delete scope 与审批路径（#28 卡 4b）", () => {
    it("审批文案含将删路径：scope 优先，无 scope 用注册表 file", async () => {
        await resetState();
        const t = (memoryTools as any[]).find((x) => x.function.name === "memory_delete");
        const ra = t.function.requireApproval as (a: any) => string;
        await save({ name: "path-demo", description: "d", body: "b", project: true });
        assert.match(ra({ name: "path-demo", scope: "project" }), new RegExp(记忆路径转义(PROJECT_DIR)), "scope=project → 项目源路径");
        assert.match(ra({ name: "path-demo", scope: "global" }), new RegExp(记忆路径转义(GLOBAL_MEMORY_DIR)), "scope=global → 全局源路径");
        assert.match(ra({ name: "path-demo" }), /\.md/, "无 scope → 注册表 file 也在文案里");
    });

    it("两源同名不带 scope → 不删任何文件，报错列出两个路径", async () => {
        await resetState();
        await save({ name: "dup", description: "g版", body: "global-body" });
        await save({ name: "dup", description: "p版", body: "project-body", project: true });
        const out = await memDelete({ name: "dup" });
        assert.ok(typeof out !== "string" && out.status === "failed", "结构化失败");
        assert.match(out.content, /scope/);
        assert.match(out.content, new RegExp(记忆路径转义(PROJECT_DIR)), "报错含项目源路径");
        assert.match(out.content, new RegExp(记忆路径转义(GLOBAL_MEMORY_DIR)), "报错含全局源路径");
        // 两份文件都还在
        await fs.readFile(path.join(PROJECT_DIR, "dup.md"), "utf-8"); // 不抛即存在
        await fs.readFile(path.join(GLOBAL_MEMORY_DIR, "dup.md"), "utf-8");
        assert.ok(getMemory("dup"), "注册表条目保留");
    });

    it("带 scope 定向删：删对的那份、幸存者仍在册可读、回执带被删路径", async () => {
        await resetState();
        await save({ name: "dual", description: "g版", body: "global-body" });
        await save({ name: "dual", description: "p版", body: "project-body", project: true });
        const out = await memDelete({ name: "dual", scope: "project" });
        assert.ok(typeof out === "string" && out.startsWith("✅"), typeof out === "string" ? out : out.content);
        assert.match(out, new RegExp(记忆路径转义(path.join(PROJECT_DIR, "dual.md"))), "回执带被删路径");
        await assert.rejects(() => fs.readFile(path.join(PROJECT_DIR, "dual.md"), "utf-8"), undefined as unknown as never, "项目源已删");
        const kept = await memRead({ name: "dual" });
        assert.ok(typeof kept === "string" && /global-body/.test(kept), "幸存的 global 版仍在册可读");
        assert.ok(getMemory("dual")!.source === "global", "注册表条目指向幸存源");
        // 反向：再删 global
        const out2 = await memDelete({ name: "dual", scope: "global" });
        assert.ok(typeof out2 === "string");
        await assert.rejects(() => fs.readFile(path.join(GLOBAL_MEMORY_DIR, "dual.md"), "utf-8"));
        assert.equal(getMemory("dual"), undefined, "两份全删后注册表清空");
    });

    it("单源照旧删；scope 指向不存在源报错；注册表有盘上无 → 仅注销", async () => {
        await resetState();
        await save({ name: "solo", description: "d", body: "b" });
        const out = await memDelete({ name: "solo" });
        assert.ok(typeof out === "string" && out.startsWith("✅"));
        assert.equal(getMemory("solo"), undefined);

        const miss = await memDelete({ name: "solo", scope: "project" });
        assert.ok(typeof miss !== "string" && miss.status === "failed" && /project 源不存在/.test(miss.content));

        // 注册表有、两盘皆无（哑 file）：仅注销注册表
        registerMemory({ name: "ghost", description: "d", type: "user", body: "b", source: "global", file: "Z:/no/such/file.md" });
        const ghostOut = await memDelete({ name: "ghost" });
        assert.ok(typeof ghostOut === "string" && /注册表条目/.test(ghostOut));
        assert.equal(getMemory("ghost"), undefined);
    });
});
