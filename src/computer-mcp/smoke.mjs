/** stdio 冒烟：initialize → tools/list → tools/call(list_windows) 三连，校验 JSON-RPC 形态。 */
import { spawn } from "child_process";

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
proc.stderr.on("data", (c) => process.stderr.write(`[srv] ${c}`));
const req = (id, method, params) => new Promise((res) => { pending.set(id, res); send({ jsonrpc: "2.0", id, method, params }); });

const init = await req(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
console.log("initialize →", init.result.serverInfo.name, init.result.capabilities.tools !== undefined ? "tools✓" : "tools✗");

const tools = await req(2, "tools/list", {});
console.log("tools/list →", tools.result.tools.map((t) => t.name).join(", "));

const call = await req(3, "tools/call", { name: "list_windows", arguments: {} });
const text = call.result.content?.[0]?.text ?? "";
console.log("list_windows → isError:", call.result.isError, "|", text.slice(0, 160).replace(/\n/g, " | "));

const shot = await req(4, "tools/call", { name: "screenshot", arguments: {} });
const imgPart = shot.result.content?.find((p) => p.type === "image");
console.log("screenshot → isError:", shot.result.isError, "| image part:", imgPart ? `${imgPart.mimeType} ${Math.round((imgPart.data?.length ?? 0) / 1024)}KB(b64)` : "MISSING");

proc.kill();
const pass = init.result.capabilities.tools !== undefined && tools.result.tools.length === 8 && call.result.isError === false && imgPart;
console.log(pass ? "\nSMOKE PASS (8 tools, winlist+image ok)" : "\nSMOKE FAIL");
process.exit(pass ? 0 : 1);
