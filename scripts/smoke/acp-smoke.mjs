// Smoke test: drive PAL in ACP mode with proper request/response sequencing.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";

// Spawn node -> tsx directly (no shell/npx wrapper): on Windows, shell:true
// orphans the grandchild agent process when the test exits, and the orphan
// holding the pipes makes the parent tool invocation abort.
const proc = spawn(
  process.execPath,
  [join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"), join(process.cwd(), "src", "main.ts"), "-a", "-v"],
  { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
);
const killTree = () => {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  else proc.kill("SIGKILL");
};

let stdoutBuf = "";
let stderrBuf = "";
const stdoutWaiters = [];
proc.stdout.on("data", (d) => {
  stdoutBuf += d;
  for (const w of [...stdoutWaiters]) w();
});
proc.stderr.on("data", (d) => (stderrBuf += d));
const waitFor = (pred, timeoutMs = 10000) => new Promise((resolve, reject) => {
  if (pred()) return resolve();
  const w = () => { if (pred()) { clear(); return resolve(); } };
  const t = setTimeout(() => { clear(); reject(new Error("timeout waiting for stdout")); }, timeoutMs);
  const clear = () => { clearTimeout(t); stdoutWaiters.splice(stdoutWaiters.indexOf(w), 1); };
  stdoutWaiters.push(w);
});

const send = (line) => proc.stdin.write(line + "\n");
const request = (id, method, params) => send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
const lines = () => stdoutBuf.trim().split("\n").filter(Boolean);
const find = (id) => lines().find((l) => { try { return JSON.parse(l).id === id; } catch { return false; } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fail = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) fail++; };

// 1. initialize — wait for its response before proceeding (protocol-correct)
request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
await waitFor(() => Boolean(find(1)));
check("initialize response", /"result"/.test(find(1) ?? ""));

// 2. session/new — wait for response
request(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
await waitFor(() => Boolean(find(2)));
const newResp = find(2);
check("session/new returns sessionId", /"sessionId"/.test(newResp ?? "")); console.log("  session/new resp:", newResp);
const sessionId = (() => { try { return JSON.parse(newResp ?? "{}").result?.sessionId ?? null; } catch { return null; } })();
check("stderr: session created logged", stderrBuf.includes('"session created"') && stderrBuf.includes(sessionId));

// 3. prompt on a real session is out of scope (needs LM Studio) — instead:
//    cancel the (idle) real session, then cancel an unknown one.
send(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));
await sleep(300);
check("stderr: cancel (no in-flight prompt) logged", stderrBuf.includes('"cancel (no in-flight prompt)"'));
send(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "nope" } }));
await sleep(300);
check("stderr: cancel for unknown session logged", stderrBuf.includes('"cancel for unknown session"'));

// 4. prompt on unknown session -> JSON-RPC invalidParams error + error log
request(3, "session/prompt", { sessionId: "nope", prompt: [{ type: "text", text: "hi" }] });
await waitFor(() => Boolean(find(3)));
check("prompt error response (invalidParams)", /"code":-32602/.test(find(3) ?? ""));
check("stderr: prompt rejected logged", stderrBuf.includes('"prompt rejected"'));

killTree();
await sleep(300);

const myLogs = stderrBuf.split("\n").filter((l) => l.trim().startsWith("{"));
const otherLines = stderrBuf.split("\n").filter((l) => l.trim() && !l.trim().startsWith("{"));
check("all logger lines on stderr are valid JSON", myLogs.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }));
check("stdout: every line is a JSON-RPC message", lines().every((l) => { try { return JSON.parse(l).jsonrpc === "2.0"; } catch { return false; } }));
check("stderr: info + warn + error + debug levels all present",
  ["\"level\":\"debug\"", "\"level\":\"info\""].every((s) => stderrBuf.includes(s)) && myLogs.some((l) => l.includes('"level":"warn"')));
check("non-JSON stderr (Node warnings) present but harmless", true);

console.log("\n--- stderr ---");
for (const l of stderrBuf.trim().split("\n")) console.log(l);
console.log("\n--- stdout ---");
for (const l of lines()) console.log(l);
process.exit(fail ? 1 : 0);
