// Unit tests for LM Studio model discovery (src/lmstudio.ts).
// `fetch` is mocked per test — no network, no live LM Studio. The module's
// LMStudioModel fixture shape only matters for the fields the code reads,
// since fetchModels casts the response JSON structurally.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { getLMStudioModels } from "../src/lmstudio.js";

const LM_URL = "http://127.0.0.1:1234";

/** A well-formed LM Studio /api/v1/models entry (type "llm"). */
function fixtureModel(key: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "llm",
    publisher: "fixture",
    key,
    display_name: `${key} Display`,
    size_bytes: 1_000,
    params_string: null,
    loaded_instances: [
      {
        id: "instance-1",
        config: {
          context_length: 8_192,
          eval_batch_size: 512,
          flash_attention: true,
          num_experts: 0,
          offload_kv_cache_to_gpu: false,
        },
      },
    ],
    max_context_length: 4_096,
    format: "gguf",
    variants: [],
    selected_variant: "",
    ...overrides,
  };
}

/** A real Response carrying the fixture body as JSON. */
function okResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Normalize a fetch input to its URL string (no [object Object] surprises). */
function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** Mock global fetch, recording every call. Auto-restored when the test ends. */
function mockFetch(
  t: TestContext,
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): Array<{ url: string; init: RequestInit | undefined }> {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

/**
 * Keep expected-error log.error output out of the test report. The silencing
 * stays installed until `fn()`'s promise settles, so errors logged while the
 * rejection propagates are captured too.
 */
async function withSilencedStderr<R>(fn: () => Promise<R> | R): Promise<R> {
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    return await fn();
  } finally {
    process.stderr.write = original;
  }
}

function abortError(): Error {
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

describe("getLMStudioModels", () => {
  test("queries the LM Studio models endpoint once", async (t) => {
    const calls = mockFetch(t, () => okResponse({ models: [] }));
    const models = await getLMStudioModels();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, `${LM_URL}/api/v1/models`);
    assert.deepEqual(models.getModels("lmstudio"), []);
  });

  test("keeps only entries of type llm", async (t) => {
    mockFetch(t, () =>
      okResponse({
        models: [
          fixtureModel("kept"),
          { ...fixtureModel("dropped"), type: "embedding" },
          { ...fixtureModel("dropped2"), type: "vision" },
        ],
      }),
    );
    const models = await getLMStudioModels();
    assert.deepEqual(
      models.getModels("lmstudio").map((m) => m.id),
      ["kept"],
    );
  });

  test("a response without a models array yields no models", async (t) => {
    mockFetch(t, () => okResponse({}));
    const models = await getLMStudioModels();
    assert.deepEqual(models.getModels("lmstudio"), []);
  });

  test("registers the provider under the lmstudio id", async (t) => {
    mockFetch(t, () => okResponse({ models: [fixtureModel("m1")] }));
    const models = await getLMStudioModels();
    const provider = models.getProvider("lmstudio");
    assert.ok(provider, "lmstudio provider missing");
    assert.equal(provider.id, "lmstudio");
    assert.equal(provider.baseUrl, LM_URL);
    assert.equal(models.getModels("lmstudio").length, 1);
  });

  test("maps model identity, api, and zero cost", async (t) => {
    mockFetch(t, () => okResponse({ models: [fixtureModel("qwen4")] }));
    const [model] = (await getLMStudioModels()).getModels("lmstudio");
    assert.ok(model);
    assert.equal(model.id, "qwen4");
    assert.equal(model.name, "qwen4 Display");
    assert.equal(model.provider, "lmstudio");
    assert.equal(model.api, "openai-completions");
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(model.maxTokens, 4_096);
    assert.equal(model.baseUrl, `${LM_URL}/v1/`);
  });

  test("maps capabilities: vision widens input, reasoning sets the flag", async (t) => {
    mockFetch(t, () =>
      okResponse({
        models: [
          fixtureModel("visionary", {
            capabilities: { vision: true, reasoning: { allowed_options: ["low"], default: "low" } },
          }),
          fixtureModel("plain"),
        ],
      }),
    );
    const models = (await getLMStudioModels()).getModels("lmstudio");
    const [visionary, plain] = models;
    assert.ok(visionary && plain);
    assert.deepEqual(visionary.input, ["text", "image"]);
    assert.equal(visionary.reasoning, true);
    assert.deepEqual(plain.input, ["text"]);
    assert.equal(plain.reasoning, false);
  });

  test("contextWindow prefers the loaded instance, falling back to max_context_length", async (t) => {
    mockFetch(t, () =>
      okResponse({
        models: [
          fixtureModel("loaded"), // instance context_length 8192 vs max 4096
          fixtureModel("unloaded", { loaded_instances: [] }),
        ],
      }),
    );
    const models = (await getLMStudioModels()).getModels("lmstudio");
    const [loaded, unloaded] = models;
    assert.ok(loaded && unloaded);
    assert.equal(loaded.contextWindow, 8_192);
    assert.equal(unloaded.contextWindow, 4_096);
  });

  test("a non-OK HTTP status rejects mentioning the status", async (t) => {
    mockFetch(t, () => new Response("", { status: 503 }));
    const err = await withSilencedStderr(() => getLMStudioModels().catch((e: unknown) => e));
    assert.ok(err instanceof Error);
    assert.match(err.message, /LM Studio HTTP status: 503/);
  });

  test("a transport failure rejects with the original error", async (t) => {
    mockFetch(t, () => Promise.reject(new Error("ECONNREFUSED")));
    const err = await withSilencedStderr(() => getLMStudioModels().catch((e: unknown) => e));
    assert.ok(err instanceof Error);
    assert.match(err.message, /ECONNREFUSED/);
  });

  test("a hung fetch is aborted after 5s and wrapped with the cause attached", async (t) => {
    // Fast-forward the module's 5s AbortController deadline with mock timers.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    mockFetch(t, (_url, init) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(abortError());
        else signal?.addEventListener("abort", () => reject(abortError()), { once: true });
      }),
    );
    const err = await withSilencedStderr(async () => {
      const settled = getLMStudioModels().catch((e: unknown) => e);
      t.mock.timers.tick(5_000);
      return settled;
    });
    assert.ok(err instanceof Error);
    assert.match(err.message, /LM Studio request timed out/);
    assert.equal((err.cause as Error | undefined)?.name, "AbortError");
  });
});