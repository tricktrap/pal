/**
 * Reliability plan, step 2 (items 1 + 2) verification.
 *
 * Item 1 — cancel actually cancels:
 *   a) session/cancel mid-generation returns stopReason "cancelled" promptly
 *      (the harness work is really torn down, not just flagged);
 *   b) a superseding prompt cancels the prior one, so the new prompt is not
 *      silently queued behind abandoned work.
 * Item 2 — bounded time:
 *   a wall-clock watchdog turns a stalled prompt into a clean "cancelled"
 *      stop within PROMPT_TIMEOUT_MS.
 *
 * Requires LM Studio on http://127.0.0.1:1234 and a model named by
 * PAL_MODEL_ID (ACP sessions have no model otherwise; prompts settle at once
 * as no_model). Each agent under test runs in its own temp cwd, so it gets
 * its own agent.sqlite and never contends with the shared root conversation
 * of a running instance.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TSX_CLI = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const MAIN = join(process.cwd(), "src", "main.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fail = 0;
const check = (name, ok, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!ok) fail++;
};

function startAgent(env) {
  const cwd = mkdtempSync(join(tmpdir(), "pal-step2-"));
  const proc = spawn(process.execPath, [TSX_CLI, MAIN, "-a"], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const buf = { out: "", err: "" };
  const waiters = new Set();
  const notify = () => { for (const w of [...waiters]) w(); };
  proc.stdout.on("data", (d) => { buf.out += d; notify(); });
  proc.stderr.on("data", (d) => { buf.err += d; notify(); });

  const lines = () =>
    buf.out.split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  const find = (id) => lines().find((m) => m.id === id);
  const request = (id, method, params) =>
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const notifyOnly = (method, params) =>
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  const waitFor = (pred, ms, what) =>
    new Promise((resolve, reject) => {
      const w = () => { if (pred()) { clearTimeout(t); waiters.delete(w); resolve(); } };
      const t = setTimeout(() => { waiters.delete(w); reject(new Error(`timeout waiting for ${what}`)); }, ms);
      waiters.add(w);
      w();
    });
  return { proc, cwd, buf, find, request, notifyOnly, waitFor };
}

function killAgent(agent) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(agent.proc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    agent.proc.kill("SIGKILL");
  }
}

const stopReason = (agent, id) => {
  const msg = agent.find(id);
  return msg?.result?.stopReason ?? (msg?.error ? `<error ${msg.error.code}>` : null);
};

// ---------------------------------------------------------------------------
// Test 1: wall-clock watchdog (item 2) — PROMPT_TIMEOUT_MS=2500 must produce
// a clean "cancelled" stop even though the model keeps "generating".
// ---------------------------------------------------------------------------
{
  const agent = startAgent({ PROMPT_TIMEOUT_MS: "2500", PAL_MODEL_ID: "qwen/qwen4-35b-a3b" });
  try {
    agent.request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    await agent.waitFor(() => Boolean(agent.find(1)), 60_000, "initialize");
    agent.request(2, "session/new", { cwd: agent.cwd, mcpServers: [] });
    await agent.waitFor(() => Boolean(agent.find(2)), 30_000, "session/new");
    const sessionId = agent.find(2)?.result?.sessionId;
    check("watchdog: session created", Boolean(sessionId));

    const t0 = Date.now();
    agent.request(3, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Write an essay of at least 3000 words about the history of ceramics." }],
    });
    await agent.waitFor(() => Boolean(agent.find(3)), 30_000, "watchdog-cancelled prompt");
    const dt = Date.now() - t0;
    check("watchdog: prompt returns stopReason 'cancelled'", stopReason(agent, 3) === "cancelled",
      `stopReason=${stopReason(agent, 3)} after ${dt}ms`);
    check("watchdog: expiry bounded by PROMPT_TIMEOUT_MS", dt < 20_000, `${dt}ms`);
    check("watchdog: expiry logged", agent.buf.err.includes("prompt watchdog expired"));
  } finally {
    killAgent(agent);
    rmSync(agent.cwd, { recursive: true, force: true });
    await sleep(300);
  }
}

// ---------------------------------------------------------------------------
// Test 2: client cancel takes effect (item 1a) + supersession (item 1b).
// Generous PROMPT_TIMEOUT_MS so only cancellation — not the watchdog — ends
// these prompts.
// ---------------------------------------------------------------------------
{
  const agent = startAgent({ PROMPT_TIMEOUT_MS: "90000", PAL_MODEL_ID: "qwen/qwen4-35b-a3b" });
  try {
    agent.request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    await agent.waitFor(() => Boolean(agent.find(1)), 60_000, "initialize");
    agent.request(2, "session/new", { cwd: agent.cwd, mcpServers: [] });
    await agent.waitFor(() => Boolean(agent.find(2)), 30_000, "session/new");
    const sessionId = agent.find(2)?.result?.sessionId;
    check("cancel: session created", Boolean(sessionId));

    // 2a. cancel mid-generation -> prompt response must be "cancelled", fast.
    agent.request(10, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Count slowly from 1 to 500, one number per line, with a sentence about each." }],
    });
    await sleep(2_000); // let the run get going
    const t0 = Date.now();
    agent.notifyOnly("session/cancel", { sessionId });
    await agent.waitFor(() => Boolean(agent.find(10)), 30_000, "cancelled prompt");
    const dt = Date.now() - t0;
    check("cancel: in-flight prompt returns stopReason 'cancelled'", stopReason(agent, 10) === "cancelled",
      `stopReason=${stopReason(agent, 10)} after ${dt}ms`);
    check("cancel: cancellation takes effect promptly", dt < 15_000, `${dt}ms`);

    // 2b. supersession: prompt 11 is abandoned by prompt 12 almost at once.
    //     Before the fix, 11 would sit queued behind 10's (abandoned) work
    //     and 12 behind 11 — every client-visible delay multiplied.
    agent.request(11, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Count slowly from 1 to 500, one number per line, with a sentence about each." }],
    });
    await sleep(500);
    agent.request(12, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Say goodbye in one word." }],
    });
    await agent.waitFor(() => Boolean(agent.find(12)), 90_000, "superseded prompt");
    check("supersession: prior prompt returns stopReason 'cancelled'", stopReason(agent, 11) === "cancelled",
      `stopReason=${stopReason(agent, 11)}`);
    check("supersession: superseding prompt completes", stopReason(agent, 12) === "end_turn",
      `stopReason=${stopReason(agent, 12)}`);
    check("supersession: supersession logged", agent.buf.err.includes("superseding in-flight prompt"));
  } finally {
    killAgent(agent);
    rmSync(agent.cwd, { recursive: true, force: true });
    await sleep(300);
  }
}

console.log(fail ? `\n${fail} check(s) FAILED` : "\nall checks passed");
process.exit(fail ? 1 : 0);
