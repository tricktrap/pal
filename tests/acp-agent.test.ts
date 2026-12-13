// Unit tests for the ACP agent (src/acp.ts) — the reliability contract:
// client cancel is honoured, waits are bounded, and an unanswered settlement
// never fakes success. Harness-side work is faked (tests/helpers/fakes.ts);
// no SQLite, no model, no network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { AcpAgent, type AcpAgentTimeouts } from "../src/acp.js";
import { makeFakeBackend } from "./helpers/fakes.js";

// Keep the agent's structured log output out of the test report. This test
// file never asserts on logging, so silence it for the whole process.
process.stderr.write = () => true;

/** Wire an agent to a fresh fake backend. */
function setup(timeouts?: AcpAgentTimeouts) {
  const backend = makeFakeBackend();
  const agent = new AcpAgent(backend.harness as Harness, BACKGROUND_CONTEXT, timeouts);
  const cx = backend.agentContext as acp.AgentContext;
  return { agent, backend, cx };
}

/** Capture a rejected promise's error instead of throwing. */
function capture(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  );
}

/** Let queued microtasks/timers run so the agent reaches its await points. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function promptRequest(sessionId: string, text = "hello from client"): acp.PromptRequest {
  return { sessionId, prompt: [{ type: "text", text }] };
}

describe("AcpAgent", () => {
  test("initialize reports the protocol version and no loadSession", () => {
    const { agent } = setup();
    const res = agent.initialize({} as acp.InitializeRequest);
    assert.equal(res.protocolVersion, acp.PROTOCOL_VERSION);
    assert.equal(res.agentCapabilities?.loadSession, false);
    assert.equal(res.agentInfo?.name, "PAL");
  });

  test("newSession mints a 32-hex session id bound to the harness conversation", async () => {
    const { agent, backend, cx } = setup();
    const res = await agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest);
    assert.match(res.sessionId, /^[0-9a-f]{32}$/);
    assert.equal(backend.rootCalls.length, 1);
    // The session is live: a prompt on it reaches the fake conversation.
    backend.settledRecord = { id: "s1", type: "input", status: "done", answer: { content: "ok" } };
    const prompt = await agent.prompt(promptRequest(res.sessionId), cx);
    assert.equal(prompt.stopReason, "end_turn");
    assert.equal(backend.submitCalls.length, 1);
  });

  test("newSession is bounded: a hanging harness.root fails fast", async () => {
    const { agent, backend } = setup({ newSessionTimeoutMs: 50 });
    backend.rootBehavior = { kind: "hang" };
    const started = performance.now();
    const err = await capture(agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest));
    const elapsed = performance.now() - started;
    // The agent converts any harness.root failure (including the watchdog's
    // WaitTimeoutError) into a JSON-RPC internal error.
    assert.ok(err instanceof acp.RequestError, `expected RequestError, got ${String(err)}`);
    assert.equal(err.code, -32603);
    assert.match(err.message, /WaitTimeoutError.*did not settle within 50ms/);
    assert.ok(elapsed < 5_000, `bounded wait took ${elapsed}ms`);
  });

  test("newSession converts a failing harness.root into an internal error", async () => {
    const { agent, backend } = setup();
    backend.rootBehavior = { kind: "reject", error: new Error("sqlite is locked") };
    const err = await capture(agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest));
    assert.ok(err instanceof acp.RequestError);
    assert.equal(err.code, -32603);
    assert.match(err.message, /sqlite is locked/);
  });

  test("prompt with an unknown session id is an invalidParams error", async () => {
    const { agent, cx } = setup();
    const err = await capture(agent.prompt(promptRequest("no-such-session"), cx));
    assert.ok(err instanceof acp.RequestError);
    assert.equal(err.code, -32602);
    assert.match(err.message, /Session not found/);
  });

  test("happy path: a done settlement commits the answer and ends the turn", async () => {
    const { agent, backend, cx } = setup();
    backend.settledRecord = {
      id: "s1",
      type: "input",
      status: "done",
      answer: { content: [{ type: "text", text: "model reply" }] },
    };
    const sessionId = (await agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest)).sessionId;
    const res = await agent.prompt(promptRequest(sessionId), cx);
    assert.equal(res.stopReason, "end_turn");
    // The client prompt reached the conversation as input content.
    assert.deepEqual(backend.submitCalls[0]?.input, { type: "input", content: [{ type: "text", text: "hello from client" }] });
    // The answer was committed and streamed back as a message chunk.
    assert.equal(backend.committed.length, 1);
    const updates = backend.notifications.map((n) => (n.params as { update: acp.SessionUpdate }).update);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.sessionUpdate, "agent_message_chunk");
  });

  test("an unanswered settlement surfaces as an internal error, not a fake end_turn", async () => {
    const { agent, backend, cx } = setup();
    backend.settledRecord = { id: "s1", type: "input", status: "unanswered", reason: "no_model" };
    const sessionId = (await agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest)).sessionId;
    const err = await capture(agent.prompt(promptRequest(sessionId), cx));
    assert.ok(err instanceof acp.RequestError);
    assert.equal(err.code, -32603);
    assert.match(err.message, /Prompt settled unanswered: no_model/);
    assert.deepEqual(err.data, { reason: "no_model" });
  });

  test("client cancel aborts the in-flight prompt and reports cancelled", async () => {
    const { agent, backend, cx } = setup();
    backend.waitBehavior = "abort";
    const sessionId = (await agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest)).sessionId;
    const pending = agent.prompt(promptRequest(sessionId), cx);
    await tick(); // let the prompt reach submission.wait
    await agent.cancelSession({ sessionId });
    const res = await pending;
    assert.equal(res.stopReason, "cancelled");
    assert.equal(backend.abortCount, 1);
  });

  test("supersession cancels the first prompt and the second completes", async () => {
    const { agent, backend, cx } = setup();
    backend.waitBehavior = "abort";
    const sessionId = (await agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest)).sessionId;
    const first = agent.prompt(promptRequest(sessionId), cx);
    await tick(); // first prompt is now waiting
    backend.waitBehavior = "settle";
    backend.settledRecord = { id: "s2", type: "input", status: "done", answer: { content: "second" } };
    const second = agent.prompt(promptRequest(sessionId), cx);
    const [firstRes, secondRes] = await Promise.all([first, second]);
    assert.equal(firstRes.stopReason, "cancelled");
    assert.equal(secondRes.stopReason, "end_turn");
    assert.ok(backend.abortCount >= 1);
  });

  test("the watchdog cancels a prompt that never settles", async () => {
    const { agent, backend, cx } = setup({ promptTimeoutMs: 50 });
    backend.waitBehavior = "abort"; // wait only settles via the abort signal
    const sessionId = (await agent.newSession({ cwd: "C:/tmp" } as acp.NewSessionRequest)).sessionId;
    const started = performance.now();
    const res = await agent.prompt(promptRequest(sessionId), cx);
    assert.equal(res.stopReason, "cancelled");
    assert.ok(performance.now() - started < 5_000);
    assert.equal(backend.abortCount, 1);
  });

  test("cancel for an unknown session is a silent no-op", async () => {
    const { agent } = setup();
    await agent.cancelSession({ sessionId: "nope" });
  });
});