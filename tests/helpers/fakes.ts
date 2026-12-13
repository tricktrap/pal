// Minimal fakes for the harness-side surface AcpAgent touches:
// Harness.root, Conversation.{id,submit,commit,abort}, submission.wait, and
// the ACP AgentContext notification channel. Only the members the agent
// actually reads are implemented; everything else is recorded for assertions.
import type { Context } from "@earendil-works/chord/context";

/** What a settled submission record looks like (the fields the agent reads). */
export interface SettledRecord {
  id: string;
  type: string;
  status: string;
  answer?: unknown;
  reason?: string;
}

/** How submission.wait() behaves.
 *  - "settle": resolves immediately with the configured record.
 *  - "abort": rejects when the passed context's abort signal fires
 *    (mirrors the real bounded-wait contract). */
export type WaitBehavior = "settle" | "abort";

export interface FakeBackend {
  /** Mutable test knobs. */
  waitBehavior: WaitBehavior;
  settledRecord: SettledRecord;
  rootBehavior: { kind: "resolve" } | { kind: "reject"; error: Error } | { kind: "hang" };
  /** Recorded interactions. */
  rootCalls: Array<{ context: Context; options: unknown }>;
  submitCalls: Array<{ input: unknown; context: Context }>;
  committed: unknown[];
  abortCount: number;
  notifications: Array<{ method: string; params: unknown }>;
  harness: unknown;
  agentContext: unknown;
}

/** Build a fake backend exposing harness + AgentContext fakes sharing state. */
export function makeFakeBackend(): FakeBackend {
  const backend: FakeBackend = {
    waitBehavior: "settle",
    settledRecord: { id: "sub-1", type: "input", status: "done", answer: { content: undefined } },
    rootBehavior: { kind: "resolve" },
    rootCalls: [],
    submitCalls: [],
    committed: [],
    abortCount: 0,
    notifications: [],
    harness: undefined,
    agentContext: undefined,
  };

  const conversation = {
    id: "fake-conversation-1",
    submit: (input: unknown, context: Context) => {
      backend.submitCalls.push({ input, context });
      return Promise.resolve({
        id: "fake-submission-1",
        wait: (waitContext: Context) => waitWith(backend, waitContext),
      });
    },
    commit: (fn: (tx: unknown) => unknown) => {
      const tx = {
        entry: (_cls: unknown, value: unknown) => ({ model: [value] }),
        scanEntries: () => Promise.resolve({ items: [], hasNext: () => Promise.resolve(false) }),
      };
      const result = fn(tx);
      backend.committed.push(result);
      return Promise.resolve(result);
    },
    abort: () => {
      backend.abortCount += 1;
      return Promise.resolve();
    },
  };

  backend.harness = {
    root: (context: Context, options: unknown) => {
      backend.rootCalls.push({ context, options });
      const behavior = backend.rootBehavior;
      if (behavior.kind === "reject") return Promise.reject(behavior.error);
      if (behavior.kind === "hang") return new Promise(() => undefined); // never settles
      return Promise.resolve(conversation);
    },
  };

  backend.agentContext = {
    notify: (method: string, params: unknown) => {
      backend.notifications.push({ method, params });
      return Promise.resolve();
    },
  };

  return backend;
}

/** submission.wait stand-in honoring the "settle"/"abort" behavior. */
function waitWith(backend: FakeBackend, context: Context): Promise<SettledRecord> {
  if (backend.waitBehavior === "settle") {
    return Promise.resolve(backend.settledRecord);
  }
  const signal = context.abortSignal;
  return new Promise<SettledRecord>((_, reject) => {
    const fail = () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal?.aborted) fail();
    else signal?.addEventListener("abort", fail, { once: true });
  });
}