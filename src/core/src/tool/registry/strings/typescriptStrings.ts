/**
 * @file tool/registry/strings/typescriptStrings.ts
 * @description get_diagnostics / goto_definition / find_references（typescript.ts）的用户可见结果串
 *  双语词表（#15，2026-12-03）。范围公约：只收「结果/错误」上屏串；schema description（模型面）保持中文。
 *  形态公约：表体 `satisfies LocaleTable`，取值器 `tsT()` 按调用时 currentLocale() 分发；键集一致性
 *  由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const TS_STRINGS = {
    zh: {
        fileTooLarge: (p: string, kb: number, capKb: number) => `⚠️ [文件过大]：[${p}] 约 ${kb}KB，超过 ${capKb}KB 上限（防全量 type-check 吃内存）。`,
        diagOverflowTail: (overflow: number) => `\n…(另有 ${overflow} 条诊断未显示，请缩小范围或用 run_command 跑 tsc 看全量)…`,
        diagFailOne: (p: string, msg: string) => `类型诊断失败 [${p}]: ${msg}`,
        diagUnavailable: `⚠️ [类型诊断不可用]：typescript 模块未加载（VSCode 扩展内可用；CLI 环境未必安装 typescript）。可改用 run_command 跑 \`tsc --noEmit\`。`,
        diagNoTargets: `[参数缺失]：请传 path（单文件）或 paths（批量，改完多个文件后一次验证）。`,
        diagTooManyTargets: (max: number, got: number) => `[参数超限]：单次批量诊断最多 ${max} 个文件（收到 ${got} 个）。请分批调用，或用 run_command 跑 \`tsc --noEmit\` 做项目级全量诊断。`,
        diagSectionFail: (p: string) => `—— ${p}（诊断未产出）——`,
        diagSectionOk: (p: string) => `—— ${p} ——`,
        diagBatchSummary: (n: number, totalErr: number, totalWarn: number, clean: number, failed: number) => `[批量诊断: ${n} 个文件] 共 ${totalErr} error(s), ${totalWarn} warning(s)；${clean} 个文件干净${failed ? `，${failed} 个诊断失败` : ""}`,
        diagFailAll: (msg: string) => `类型诊断失败: ${msg}`,
        gotoUnavailable: `⚠️ [跳转定义不可用]：typescript 模块未加载（VSCode 扩展内可用；CLI 环境未必安装 typescript）。`,
        noProgram: `无法取得 TS program（内部错误）。`,
        fileNotInProgram: (p: string) => `文件未纳入 program：${p}（可能无对应 tsconfig 或解析失败）。`,
        noDefinition: (p: string, line: number, column: number) => `No definition found at ${p}:${line}:${column}（确认定位在标识符上，非空白/字面量/关键字）。`,
        gotoFail: (p: string, line: number, column: number, msg: string) => `跳转定义失败 [${p}:${line}:${column}]: ${msg}`,
        refsUnavailable: `⚠️ [查找引用不可用]：typescript 模块未加载（VSCode 扩展内可用；CLI 环境未必安装 typescript）。`,
        noReferences: (p: string, line: number, column: number) => `No references found at ${p}:${line}:${column}（确认定位在标识符上，非空白/字面量/关键字）。`,
        refsHeader: (defName: string, kind: string, count: number, defLoc: string, defLib: string) => `${defName}${kind ? ` [${kind}]` : ""} — ${count} 处引用（声明 ${defLoc}）${defLib}`,
        refsOverflowTail: (overflow: number) => `\n…(另有 ${overflow} 处引用未显示；符号过热可改用 grep 按调用名扫描，或分文件缩小范围)…`,
        refsFail: (p: string, line: number, column: number, msg: string) => `查找引用失败 [${p}:${line}:${column}]: ${msg}`,
    },
    en: {
        fileTooLarge: (p: string, kb: number, capKb: number) => `⚠️ [File too large]: [${p}] is about ${kb}KB, over the ${capKb}KB cap (guards against full type-check memory blowup).`,
        diagOverflowTail: (overflow: number) => `\n…(${overflow} more diagnostics hidden; narrow the scope or run tsc via run_command for the full list)…`,
        diagFailOne: (p: string, msg: string) => `Diagnostics failed [${p}]: ${msg}`,
        diagUnavailable: `⚠️ [Diagnostics unavailable]: the typescript module is not loaded (available in the VSCode extension; the CLI environment may lack typescript). Run \`tsc --noEmit\` via run_command instead.`,
        diagNoTargets: `[Missing arguments]: pass path (single file) or paths (batch — verify multiple changed files in one call).`,
        diagTooManyTargets: (max: number, got: number) => `[Too many arguments]: batch diagnostics accept at most ${max} files per call (got ${got}). Split into batches, or run \`tsc --noEmit\` via run_command for project-wide diagnostics.`,
        diagSectionFail: (p: string) => `—— ${p} (diagnostics not produced) ——`,
        diagSectionOk: (p: string) => `—— ${p} ——`,
        diagBatchSummary: (n: number, totalErr: number, totalWarn: number, clean: number, failed: number) => `[Batch diagnostics: ${n} files] ${totalErr} error(s), ${totalWarn} warning(s) total; ${clean} file(s) clean${failed ? `, ${failed} diagnostic run(s) failed` : ""}`,
        diagFailAll: (msg: string) => `Diagnostics failed: ${msg}`,
        gotoUnavailable: `⚠️ [Goto definition unavailable]: the typescript module is not loaded (available in the VSCode extension; the CLI environment may lack typescript).`,
        noProgram: `Could not obtain the TS program (internal error).`,
        fileNotInProgram: (p: string) => `File not in program: ${p} (no matching tsconfig, or resolution failed).`,
        noDefinition: (p: string, line: number, column: number) => `No definition found at ${p}:${line}:${column} (make sure the position is on an identifier, not whitespace/literal/keyword).`,
        gotoFail: (p: string, line: number, column: number, msg: string) => `Goto definition failed [${p}:${line}:${column}]: ${msg}`,
        refsUnavailable: `⚠️ [Find references unavailable]: the typescript module is not loaded (available in the VSCode extension; the CLI environment may lack typescript).`,
        noReferences: (p: string, line: number, column: number) => `No references found at ${p}:${line}:${column} (make sure the position is on an identifier, not whitespace/literal/keyword).`,
        refsHeader: (defName: string, kind: string, count: number, defLoc: string, defLib: string) => `${defName}${kind ? ` [${kind}]` : ""} — ${count} reference(s) (declared at ${defLoc})${defLib}`,
        refsOverflowTail: (overflow: number) => `\n…(${overflow} more references hidden; for a hot symbol scan by call name with grep, or narrow per file)…`,
        refsFail: (p: string, line: number, column: number, msg: string) => `Find references failed [${p}:${line}:${column}]: ${msg}`,
    },
} satisfies LocaleTable;

export const tsT = () => pickTable(TS_STRINGS);
