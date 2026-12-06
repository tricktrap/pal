/**
 * Reliability plan, step 3 (item 4: never return a silently empty turn).
 *
 * Verifies, against AcpAgent directly (fake harness — no model needed) and
 * end-to-end (real agent process):
 *   - image blocks are forwarded as agent_message_chunk image content;
 *   - toolCall blocks are forwarded as tool_call session updates;
 *   - an unanswered settlement produces a JSON-RPC error (-32603), not a
 *     fake end_turn success;
 *   - undefined content stays a successful (empty) turn, logged as a warning;
 *   - text blocks still stream (regression).
 *
 * The e2e section needs LM Studio only for model discovery at startup; it
 * runs the agent with PAL_MODEL_ID="" so prompts settle as no_model.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Unit tests import the TS source directly.
const { AcpAgent } = await import("../../src/acp.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fail = 0;
const check = (name, ok, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) fail++;
};

// ---------------------------------------------------------------------------
// Unit: drive AcpAgent.prompt with a fake conversation.
// ---------------------------------------------------------------------------

/** Capture logger stderr lines produced while `fn` runs. */
async function captureLogs(fn) {
  const original = process.stderr.write.bind(process.stderr);
  const lines = [];
  process.stderr.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return lines
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

/**
 * An AcpAgent wired to a fake conversation whose submission settles with
 * `settledRecord` and whose commit resolves to `answer`.
 */
function agentWith(settledRecord, answer) {
  const agent = new AcpAgent({} /* harness unused by prompt */, BACKGROUND_CONTEXT);
  const notifications = [];
  const conversation = {
    id: "conv-1",
    submit: async () => ({
      id: "sub-1",
      status: async () => ({}),
      wait: async () => settledRecord,
      abort: async () => {},
    }),
    commit: async () => answer,
    abort: async () => {},
  };
  agent.sessions.set("sess-1", { pendingPrompt: null, conversation });
  const cx = {
    notify: async (_method, notification) => { notifications.push(notification); },
  };
  const prompt = (sessionId = "sess-1") =>
    agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }, cx);
  return { agent, notifications, prompt };
}

const doneRecord = { id: "sub-1", type: "input", status: "done", entry: "e1", answer: "a1" };

{
  // 1. image block -> agent_message_chunk with image content
  const { notifications, prompt } = agentWith(
    doneRecord,
    { model: [{ content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] }] },
  );
  const resp = await prompt();
  const img = notifications.find((n) => n.update?.content?.type === "image");
  check("image: prompt succeeds", resp.stopReason === "end_turn");
  check("image: forwarded as agent_message_chunk", Boolean(img) && img.update.sessionUpdate === "agent_message_chunk");
  check("image: data + mimeType preserved", img?.update?.content?.data === "aGVsbG8=" && img?.update?.content?.mimeType === "image/png");
}

{
  // 2. toolCall block -> tool_call session update
  const { notifications, prompt } = agentWith(
    doneRecord,
    { model: [{ content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "x" } }] }] },
  );
  const resp = await prompt();
  const tc = notifications.find((n) => n.update?.sessionUpdate === "tool_call");
  check("toolCall: prompt succeeds", resp.stopReason === "end_turn");
  check("toolCall: tool_call update sent", Boolean(tc));
  check("toolCall: id/name/rawInput preserved",
    tc?.update?.toolCallId === "tc-1" && tc?.update?.name === "read" && tc?.update?.rawInput?.path === "x");
}

{
  // 3. unanswered settlement -> JSON-RPC error, never a fake success
  const { prompt } = agentWith({ id: "sub-1", type: "input", status: "unanswered", reason: "no_model" }, undefined);
  let err = null;
  const logs = await captureLogs(async () => {
    try {
      await prompt();
    } catch (e) {
      err = e;
    }
  });
  check("unanswered: prompt rejects", err !== null);
  check("unanswered: error code is -32603 (internal)", err?.code === -32603, `code=${err?.code}`);
  check("unanswered: reason in error data", err?.data?.reason === "no_model");
  check("unanswered: logged at error level", logs.some((l) => l.level === "error" && l.msg === "prompt unanswered"));
}

{
  // 4. undefined content -> successful empty turn, warned about
  const { notifications, prompt } = agentWith(doneRecord, { model: [{ content: undefined }] });
  const logs = await captureLogs(async () => {
    var resp = await prompt();
    check("undefined content: prompt succeeds", resp.stopReason === "end_turn");
    check("undefined content: no updates sent", notifications.length === 0);
  });
  check("undefined content: warned", logs.some((l) => l.level === "warn" && l.msg.includes("empty assistant turn")));
}

{
  // 5. regression: text + thinking still stream as message chunks
  const { notifications, prompt } = agentWith(
    doneRecord,
    { model: [{ content: [{ type: "text", text: "hello" }, { type: "thinking", thinking: "hm" }] }] },
  );
  const resp = await prompt();
  const texts = notifications.filter((n) => n.update?.sessionUpdate === "agent_message_chunk");
  check("text regression: prompt succeeds", resp.stopReason === "end_turn");
  check("text regression: both blocks forwarded", texts.length === 2 && texts[0].update.content.text === "hello");
}

// ---------------------------------------------------------------------------
// E2E: a real agent with no model configured must answer prompts with a
// JSON-RPC error (previously a fake end_turn with zero updates).
// ---------------------------------------------------------------------------
{
  const cwd = mkdtempSync(join(tmpdir(), "pal-item4-"));
  const proc = spawn(process.execPath, [join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"), join(process.cwd(), "src", "main.ts"), "-a"], {
    cwd,
    env: { ...process.env, PAL_MODEL_ID: "" }, // force no_model
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "", err = "";
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (err += d));
  const send = (o) => proc.stdin.write(JSON.stringify(o) + "\n");
  const find = (id) =>
    out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m && m.id === id);
  const waitFor = (pred, ms, what) =>
    new Promise((resolve, reject) => {
      const t = setInterval(() => { if (pred()) { clearInterval(t); clearTimeout(g); resolve(); } }, 100);
      const g = setTimeout(() => { clearInterval(t); reject(new Error(`timeout: ${what}`)); }, ms);
    });
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    await waitFor(() => Boolean(find(1)), 60_000, "initialize");
    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
    await waitFor(() => Boolean(find(2)), 30_000, "session/new");
    send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: find(2).result.sessionId, prompt: [{ type: "text", text: "hi" }] } });
    await waitFor(() => Boolean(find(3)), 30_000, "no_model prompt");
    check("e2e: no-model prompt returns a JSON-RPC error (not fake end_turn)",
      find(3).error?.code === -32603 && find(3).error?.data?.reason === "no_model",
      JSON.stringify(find(3)));
    check("e2e: unanswered logged", err.includes('"prompt unanswered"'));
  } finally {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    else proc.kill("SIGKILL");
    rmSync(cwd, { recursive: true, force: true });
    await sleep(300);
  }
}

console.log(fail ? `\n${fail} check(s) FAILED` : "\nall checks passed");
process.exit(fail ? 1 : 0);
