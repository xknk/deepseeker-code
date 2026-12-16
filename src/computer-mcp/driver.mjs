/** 驱动：node driver.mjs <tool> '<argsJson>'  单步；node driver.mjs batch '<JSON数组>'  顺序多步（一命令内连贯执行，防审批切前台）。
 *  输出 text 结果；screenshot 额外落盘图片并打印路径。 */
import { spawn } from "child_process";
import { mkdirSync, writeFileSync } from "fs";

const [mode, payload] = process.argv.slice(2);
const steps = mode === "batch" ? JSON.parse(payload) : [{ tool: mode, arguments: JSON.parse(payload ?? "{}") }];
const proc = spawn(process.execPath, ["dist/index.mjs"], { stdio: ["pipe", "pipe", "pipe"] });
const send = (m) => proc.stdin.write(JSON.stringify(m) + "\n");
const pending = new Map();
let buf = "";
proc.stdout.setEncoding("utf8");
proc.stdout.on("data", (c) => {
    buf += c;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
});
proc.stderr.on("data", () => {}); // 静默
const req = (id, method, params) => new Promise((res) => { pending.set(id, res); send({ jsonrpc: "2.0", id, method, params }); });

const timer = setTimeout(() => { console.error("driver: 120s timeout"); proc.kill(); process.exit(2); }, 120_000);
await req(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "driver", version: "0" } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
let failed = false;
for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const r = await req(100 + i, "tools/call", { name: s.tool, arguments: s.arguments ?? {} });
    if (r.result?.isError) { failed = true; console.log(`[${i + 1}/${steps.length} ${s.tool}] ERR:`, r.result.content?.[0]?.text); break; }
    for (const part of r.result?.content ?? []) {
        if (part.type === "text") console.log(`[${i + 1}/${steps.length} ${s.tool}] ${part.text.split("\n")[0].slice(0, 110)}`);
        if (part.type === "image") {
            mkdirSync("shots", { recursive: true });
            const p = `shots/${s.tool}-${Date.now()}.jpg`;
            writeFileSync(p, Buffer.from(part.data, "base64"));
            console.log(`[${i + 1}/${steps.length} ${s.tool}] IMAGE: ${p}`);
        }
    }
}
clearTimeout(timer);
proc.kill();
process.exit(failed ? 1 : 0);
