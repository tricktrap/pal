// ACP prompt flow: exercises settle-status + error logging (ACP sessions have no model configured).
import { spawn } from "node:child_process";
const proc = spawn("npx", ["tsx", "src/main.ts", "-a", "-v"], { cwd: process.cwd(), shell: true });
let out = ""; let err = "";
proc.stdout.on("data", (d) => (out += d));
proc.stderr.on("data", (d) => (err += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (l) => proc.stdin.write(l + "\n");
const waitFor = (pred, timeoutMs = 15000) => new Promise((resolve, reject) => {
  const iv = setInterval(() => { if (pred()) { clearInterval(iv); resolve(); } }, 50);
  setTimeout(() => { clearInterval(iv); reject(new Error("timeout")); }, timeoutMs);
});

send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }));
await waitFor(() => out.includes('"id":1'));
send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } }));
await waitFor(() => out.includes('"id":2'));
const m = out.match(/"sessionId":"([0-9a-f]+)"/);
if (!m) {
  console.log("FAIL no session");
  console.log("OUT:", out);
  console.log("ERR tail:", err.split("\n").slice(-10).join("\n"));
  proc.kill();
  process.exit(1);
}
const sid = m[1];
send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "Reply with the single word: pong" }] } }));
await sleep(25000); // give the model path time to succeed or fail
proc.kill();
await sleep(200);

let fail = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) fail++; };

check("request received logged", err.includes('"request received"') && err.includes('"method":"session/prompt"'));
check("submission admitted logged (debug)", err.includes('"submission admitted"'));
const hasSettled = err.includes('"submission settled"');
const hasPromptFailed = err.includes('"prompt failed"');
check("settle status OR failure is logged", hasSettled || hasPromptFailed);
if (hasSettled) {
  const line = err.split("\n").find((l) => l.includes('"submission settled"'));
  const o = JSON.parse(line);
  check("settled log has type+status", typeof o.type === "string" && typeof o.status === "string");
  if (o.status === "unanswered") check("settled log has reason", typeof o.reason === "string");
}
check("prompt response/error on stdout for id:3", out.includes('"id":3'));

console.log("\n--- relevant stderr ---");
for (const l of err.split("\n")) if (/(session\/prompt|submission|prompt failed|prompt cancelled|assistant content|update sent|empty assistant)/.test(l)) console.log(l);
console.log("\n--- stdout (id:3) ---");
for (const l of out.trim().split("\n")) if (l.includes('"id":3')) console.log(l.slice(0, 300));
process.exit(fail ? 1 : 0);
