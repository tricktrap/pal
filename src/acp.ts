import * as acp from "@agentclientprotocol/sdk"
import type { SessionUpdate } from "@agentclientprotocol/sdk"
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { ImageContent, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { AssistantEntry } from "@earendil-works/pi-durable";

import { Readable, Writable } from "node:stream";
import { describeError, log } from "./log.js";
import { resolveModelId } from "./model.js";
import { withTimeout } from "./wait.js";

/**
 * Wall-clock deadline for one prompt (reliability plan item 2): a prompt that
 * does not settle within this window is cancelled and reported as a clean
 * `cancelled` stop. Override with the PROMPT_TIMEOUT_MS env var.
 */
const PROMPT_TIMEOUT_MS = Number(process.env.PROMPT_TIMEOUT_MS ?? 120_000);

/**
 * Deadline for `harness.root()` at session/new (reliability plan item 2):
 * it can block (e.g. a SQLite lock); the client must get an error, not a hang.
 */
const NEW_SESSION_TIMEOUT_MS = Number(process.env.NEW_SESSION_TIMEOUT_MS ?? 30_000);

/** Per-instance overrides for the watchdog deadlines; defaults are the
 * env-backed module constants above. Used by unit tests for determinism. */
export interface AcpAgentTimeouts {
  promptTimeoutMs?: number;
  newSessionTimeoutMs?: number;
}

interface AgentSession {
  pendingPrompt: AbortController | null;
  conversation: Conversation;
}

type AssistantContent =
  | string
  | TextContent[]
  | (TextContent | ImageContent)[]
  | (TextContent | ThinkingContent | ToolCall)[]
  | undefined;

export class AcpAgent {
  private sessions: Map<string, AgentSession>;
  private harness: Harness;
  private context: Context;
  private promptTimeoutMs: number;
  private newSessionTimeoutMs: number;

  constructor(harness: Harness, context = BACKGROUND_CONTEXT, timeouts: AcpAgentTimeouts = {}) {
    this.sessions = new Map();
    this.harness = harness;
    this.context = context;
    this.promptTimeoutMs = timeouts.promptTimeoutMs ?? PROMPT_TIMEOUT_MS;
    this.newSessionTimeoutMs = timeouts.newSessionTimeoutMs ?? NEW_SESSION_TIMEOUT_MS;
  }

  initialize(_params: acp.InitializeRequest): acp.InitializeResponse {
    log.info("request received", { method: "initialize" });
    const response: acp.InitializeResponse = {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
      },
      agentInfo: {
        name: "PAL",
        version: "0.1.0"
      }
    };
    log.debug("response sent", { method: "initialize", bytes: JSON.stringify(response).length });
    return response;
  }

  async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    log.info("request received", { method: "session/new", cwd: params.cwd });

    const sessionId = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Every session carries a model: PAL_MODEL_ID overrides, the shared
    // default otherwise (conformance plan, ACP-PROMPT-001/003 — a model-less
    // session settles every prompt instantly as unanswered, and the TCK
    // requires a successful prompt result).
    const modelId = resolveModelId();

    let conversation: Conversation;
    try {
      // Bounded wait: harness.root() can block (e.g. a SQLite lock). A clean
      // error at startup beats a client that hangs forever.
      conversation = await withTimeout(
        this.harness.root(this.context, {
          agent: {
            model: { provider: "lmstudio", modelId },
            cwd: params.cwd
          }
        }),
        this.newSessionTimeoutMs,
      );
    } catch (err) {
      log.error("session/new failed", { method: "session/new", sessionId, modelId, err: describeError(err) });
      throw acp.RequestError.internalError(undefined, describeError(err));
    }

    this.sessions.set(sessionId, {
      pendingPrompt: null,
      conversation
    });
    log.info("session created", { method: "session/new", sessionId, conversation: conversation.id, modelId });

    const response: acp.NewSessionResponse = { sessionId };
    log.debug("response sent", { method: "session/new", sessionId, bytes: JSON.stringify(response).length });
    return response;
  }

  async prompt(
    params: acp.PromptRequest,
    cx: acp.AgentContext
  ): Promise<acp.PromptResponse> {
    log.info("request received", {
      method: "session/prompt",
      sessionId: params.sessionId,
      blocks: params.prompt.length
    });

    const session = this.sessions.get(params.sessionId);

    if (!session) {
      log.error("prompt rejected", { method: "session/prompt", sessionId: params.sessionId, reason: "unknown session" });
      throw acp.RequestError.invalidParams(params.sessionId, "Session not found");
    }

    if (session.pendingPrompt) {
      log.warn("superseding in-flight prompt", { method: "session/prompt", sessionId: params.sessionId });
      try {
        // A superseding prompt cancels the prior one for real (item 1), so the
        // new input does not silently queue behind work the client abandoned.
        await this.cancelPrompt(session);
      } catch (err) {
        log.error("superseding cancel failed", { method: "session/prompt", sessionId: params.sessionId, err: describeError(err) });
      }
    }
    const controller = new AbortController();
    session.pendingPrompt = controller;
    // Wire the controller into the harness context (item 1): aborting it
    // cancels this prompt's submission wait instead of being ignored.
    const promptContext = withAbortSignal(controller.signal, this.context);

    // Wall-clock watchdog (item 2): every prompt succeeds or fails within a
    // bounded time, whatever the model or harness does.
    const watchdog = setTimeout(() => {
      // Stale if this prompt was already superseded: aborting now would
      // cancel the superseding prompt's controller instead of this one's.
      if (session.pendingPrompt !== controller) return;
      log.warn("prompt watchdog expired", { method: "session/prompt", sessionId: params.sessionId, timeoutMs: this.promptTimeoutMs });
      controller.abort();
      // Aborting the controller only cancels our wait; the harness keeps
      // generating unless the conversation is torn down too.
      void this.cancelPrompt(session).catch((err) =>
        log.error("watchdog cancel failed", { method: "session/prompt", sessionId: params.sessionId, err: describeError(err) }));
    }, this.promptTimeoutMs);

    let cancelled = false;
    let unansweredReason: string | undefined;
    try {
      const submission = await session.conversation.submit({
        type: "input",
        content: params.prompt.map((cb) => this.toInternalContentBlock(params.sessionId, cb))
      }, promptContext);
      log.debug("submission admitted", { method: "session/prompt", sessionId: params.sessionId, submission: submission.id });

      const settled = await submission.wait(promptContext);
      log.info("submission settled", {
        method: "session/prompt",
        sessionId: params.sessionId,
        submission: settled.id,
        type: settled.type,
        status: settled.status,
        ...(settled.status === "unanswered" ? { reason: settled.reason } : {})
      });
      if (controller.signal.aborted) {
        // Cancelled (client cancel, supersession, or watchdog); the settled
        // record is moot — report a clean cancellation, not a fake success.
        cancelled = true;
      } else if (settled.type === "input" && settled.status === "done") {
        const answer = await session.conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), promptContext);

        await this.handleModelResponse(params.sessionId, cx, answer?.model?.[0]?.content);
      } else if (settled.type === "input" && settled.status === "unanswered") {
        // Plan item 4: never fake a successful turn. Thrown after the
        // try/finally so the catch below doesn't double-wrap it.
        unansweredReason = settled.reason;
      }
    } catch (err) {
      // Check the controller this prompt installed, not session.pendingPrompt:
      // a superseding prompt may have replaced it by now.
      if (controller.signal.aborted) {
        // Client cancel, supersession, or watchdog timeout — a clean stop, not a failure.
        log.warn("prompt cancelled", { method: "session/prompt", sessionId: params.sessionId, err: describeError(err) });
        cancelled = true;
      } else {
        // Genuine failures stay errors: v1 has no "error" stop reason.
        log.error("prompt failed", { method: "session/prompt", sessionId: params.sessionId, err: describeError(err) });
        throw acp.RequestError.internalError(undefined, describeError(err));
      }
    } finally {
      clearTimeout(watchdog);
      // Only clear if we're still the pending prompt — a superseding prompt
      // may have installed its own controller by now.
      if (session.pendingPrompt === controller) {
        session.pendingPrompt = null;
      }
    }

    if (unansweredReason !== undefined) {
      log.error("prompt unanswered", { method: "session/prompt", sessionId: params.sessionId, reason: unansweredReason });
    }

    // An answered turn ends the turn; a settled-but-unanswered one (e.g. no
    // model configured) reports the schema-defined "refusal" stop reason —
    // honest, successful, and protocol-valid, where a JSON-RPC error would
    // fail every prompt requirement (conformance plan, ACP-PROMPT-001/003).
    // A cancelled turn stays "cancelled"; we never fake an "end_turn".
    const response: acp.PromptResponse = cancelled
      ? { stopReason: "cancelled" }
      : unansweredReason !== undefined
        ? { stopReason: "refusal" }
        : { stopReason: "end_turn" };
    log.debug("response sent", {
      method: "session/prompt",
      sessionId: params.sessionId,
      stopReason: response.stopReason,
      bytes: JSON.stringify(response).length
    });
    return response;
  }

  async cancelSession(params: acp.CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      log.warn("cancel for unknown session", { method: "session/cancel", sessionId: params.sessionId });
      return;
    }
    if (session.pendingPrompt) {
      log.info("prompt cancelled", { method: "session/cancel", sessionId: params.sessionId });
    } else {
      log.debug("cancel (no in-flight prompt)", { method: "session/cancel", sessionId: params.sessionId });
    }
    try {
      await this.cancelPrompt(session);
    } catch (err) {
      // A cancel notification has no response channel; log, don't propagate.
      log.error("cancel failed", { method: "session/cancel", sessionId: params.sessionId, err: describeError(err) });
    }
  }

  /**
   * Cancel all in-flight work for a session (reliability plan item 1): signal
   * the pending prompt's watchdog controller AND tear down the harness-side
   * work — withdraw queued inputs, mark live tasks, and resolve once the
   * conversation is idle. Both `session/cancel` and prompt supersession go
   * through here, so cancellation always takes effect.
   */
  private async cancelPrompt(session: AgentSession): Promise<void> {
    session.pendingPrompt?.abort();
    await session.conversation.abort(this.context);
  }

  private async handleModelResponse(sessionId: string, cx: acp.AgentContext, content: AssistantContent): Promise<void> {
    if (content === undefined) {
      this.handleUndefined(sessionId, cx);
      return;
    }
    if (typeof content === "string") {
      await this.handleString(sessionId, cx, content);
      return;
    }

    log.debug("assistant content", { sessionId, blocks: content.length });

    for (const block of content) {
      switch (block.type) {
        case "text":
          await this.handleText(sessionId, cx, block);
          break;
        case "image":
          await this.handleImage(sessionId, cx, block);
          break;
        case "thinking":
          await this.handleThinking(sessionId, cx, block);
          break;
        case "toolCall":
          await this.handleToolCall(sessionId, cx, block);
          break;
      }
    }
  }

  private handleUndefined(sessionId: string, _cx: acp.AgentContext): void {
    // A response with no content at all — surface it instead of a silent empty turn.
    log.warn("empty assistant turn (no content)", { sessionId, reason: "content undefined" });
  }

  private async handleString(sessionId: string, cx: acp.AgentContext, content: string): Promise<void> {
    await this.sendUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: content
      }
    });
  }

  private async handleText(sessionId: string, cx: acp.AgentContext, content: TextContent): Promise<void> {
    await this.sendUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: content.text
      }
    });
  }

  private async handleImage(sessionId: string, cx: acp.AgentContext, content: ImageContent): Promise<void> {
    // v1 carries images as image content on agent_message_chunk (plan item 4).
    log.debug("image block forwarded", { sessionId, mimeType: content.mimeType, bytes: content.data.length });
    await this.sendUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "image",
        data: content.data,
        mimeType: content.mimeType
      }
    });
  }

  private async handleThinking(sessionId: string, cx: acp.AgentContext, content: ThinkingContent): Promise<void> {
    if (!content?.thinking) {
      log.debug("thinking block skipped (empty)", { sessionId });
      return;
    }
    await this.sendUpdate(cx, sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: content.thinking
      }
    });
  }

  private async handleToolCall(sessionId: string, cx: acp.AgentContext, content: ToolCall): Promise<void> {
    // v1 has first-class tool-call updates (plan item 4): forward the call so
    // clients can render it instead of receiving nothing. Status is omitted —
    // the settlement carries no tool result, so claiming one would be a guess.
    if (content.argumentsError) {
      log.warn("tool call arguments were not valid JSON", { sessionId, toolCallId: content.id, name: content.name, error: content.argumentsError });
    }
    log.debug("tool call forwarded", { sessionId, toolCallId: content.id, name: content.name });
    await this.sendUpdate(cx, sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: content.id,
      title: content.name,
      name: content.name,
      rawInput: content.arguments
    });
  }

  /** Send a session/update notification and log its size (stdout is the protocol channel). */
  private async sendUpdate(cx: acp.AgentContext, sessionId: string, update: SessionUpdate): Promise<void> {
    const notification = { sessionId, update };
    await cx.notify(acp.methods.client.session.update, notification);
    log.debug("update sent", { sessionId, kind: update.sessionUpdate, bytes: JSON.stringify(notification).length });
  }

  private toInternalContentBlock(sessionId: string, cb: acp.ContentBlock): TextContent | ImageContent {
    if (cb.type === "text") {
      return {
        type: "text",
        text: cb.text,
      }
    } else if (cb.type === "image") {
      return {
        type: "image",
        data: cb.data,
        mimeType: cb.mimeType
      }
    } else if (cb.type === "resource_link") {
      return {
        type: "text",
        text: `Resource link: ${cb.uri}`
      }
    } else {
      log.warn("unknown content block from client", { sessionId, type: cb.type });
      return {
        type: "text",
        text: `Unknown content type from ACP bridge: ${cb.type}`,
      }
    }
  }
}

export function attachAcpAgent(harness: Harness, context: Context) {
  log.info("attaching ACP agent", { transport: "stdio" });
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;

  const stream = acp.ndJsonStream(input, output);
  const agent = new AcpAgent(harness, context);
  acp.agent({ name: "PAL" })
    .onRequest("initialize", (ctx) => agent.initialize(ctx.params))
    .onRequest("session/new", (ctx) => agent.newSession(ctx.params))
    .onRequest("session/prompt", (ctx) => agent.prompt(ctx.params, ctx.client))
    .onNotification("session/cancel", (ctx) => agent.cancelSession(ctx.params))
    .connect(stream);
  log.info("ACP agent ready", { transport: "stdio" });
}
