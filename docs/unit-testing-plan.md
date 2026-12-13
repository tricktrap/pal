# Unit Testing Plan for P.A.L.

## 1. Current state

- **No test framework and no `test` script** in `package.json`.
- One hand-rolled test exists: `wait.test.mjs` at the project root (zero-dep,
  prints PASS/FAIL, exits non-zero on failure). It's good — it just isn't
  wired into anything.
- Five ad-hoc smoke scripts at the root (`acp-smoke.mjs`, `acp-levels.mjs`,
  `acp-prompt.mjs`, `acp-item4-test.mjs`, `acp-step2-test.mjs`,
  `cleanup-queued.mjs`) that spawn the real agent. These are *integration /
  smoke* tests, not unit tests.
- Environment: Node 25, ESM, `tsx`, TypeScript 6 strict mode.

## 2. Framework choice

**Use the built-in Node test runner (`node:test` + `node:assert`), executed
via `tsx`.** Rationale:

- Zero new runtime dependencies — matches the project's minimal-dependency
  style (see `log.ts`).
- `tsx` is already a devDependency and runs TS directly, so tests can import
  `../src/*.ts` with no build step.
- Built-in `describe/it/before/after`, timeouts, and parallelism; no config.

Fallback: revisit Vitest only if we later want coverage reports, snapshots,
or browser-ish mocking conveniences. The test cases below are framework-agnostic.

## 3. Layout & wiring

```
pal/
  src/                 # unchanged
  tests/
    wait.test.ts
    log.test.ts
    lmstudio.test.ts
    acp-agent.test.ts
    helpers/fakes.ts   # fake Harness/Conversation/Context
  scripts/smoke/       # move the root-level *.mjs smoke scripts here
  package.json
```

- `package.json` scripts (implemented):
  - `"test": "node --import tsx --test tests/*.test.ts"` (Node's native TS
    stripping does not do the nodenext `.js` → `.ts` specifier mapping the
    source uses, so the tsx loader stays)
  - `"typecheck:test": "tsc --noEmit -p tests"`, `"test:smoke": "node scripts/smoke/acp-smoke.mjs"`
- Test typechecking lives in `tests/tsconfig.json` (extends the root config,
  `noEmit: true`, includes `tests` + `src`). It is named `tsconfig.json` so
  ESLint's project service picks it up for `tests/*.ts` automatically; the
  root `tsconfig.json` gained `"include": ["src"]` so the build stays
  `rootDir: src` and `dist/` unpolluted.
- `eslint.config.mjs` gained a `tests/**/*.ts` override turning off
  `no-floating-promises` (node:test promises are runner-tracked).
- Unit tests must never touch the network, SQLite, or a live LM Studio. Keep
  them deterministic; avoid sleeps > ~2 s.

## 4. Test matrix by module

### 4.1 `src/wait.ts` — pure logic (Phase 1)
Already covered by `wait.test.mjs`. Actions:
- Port to `node:test` structure (keep all six cases, incl. the child-process
  "exits promptly despite 60s deadline" probe — that one is valuable).
- Delete the old root-level file once ported.

### 4.2 `src/log.ts` — pure logic (Phase 1)
- `describeError`:
  - single Error → `"Name: message"`;
  - cause chain (`A <- caused by B <- caused by C`) renders in order;
  - truncation at 10 entries appends the marker;
  - non-Error thrown value (string, undefined, object) renders sanely;
  - Error with empty message falls back to name only.
- `log.emit` level filtering: use `log.setLevel`; capture stderr by swapping
  `process.stderr.write` (save/restore in before/after). Assert debug lines are
  suppressed at `info` threshold and pass at `debug`.
- Non-serializable field (circular object) must not throw — falls back to the
  `[log]` plain line.
- `LOG_LEVEL` env var is read at module load → test that path with a spawned
  child process (one small probe, like the wait.ts one).

### 4.3 `src/lmstudio.ts` — needs a tiny seam (Phase 2)
- Refactor: export `mapModel` (or export `fetchModels` and inject a `fetch`
  impl; Node 25's `fetch` can also just be stubbed via
  `t.mock.method(globalThis, "fetch")` — prefer the mock, zero API change).
- Cases:
  - `fetchModels` filters to `type === "llm"`;
  - `contextWindow` falls back from `loaded_instances[0]` to
    `max_context_length` when no instances;
  - non-OK HTTP status → error mentions the status;
  - abort (slow response) → error is the "LM Studio request timed out" wrapper
    with cause attached;
  - `mapModel` maps capabilities → `input: ["text","image"]` with vision,
    cost block, `baseUrl` trailing `/v1/`.

### 4.4 `src/acp.ts` — the big one; needs fake harness (Phase 3)
Build minimal fakes in `tests/helpers/fakes.ts` implementing just the surface
`AcpAgent` uses (`Harness.root`, `Conversation.submit`, `submission.wait`,
`Conversation.commit`, `Context`). Cases, in priority order:

- `initialize` returns `protocolVersion` and `loadSession: false`.
- `prompt` with unknown sessionId → `RequestError.invalidParams`.
- Happy path: fake submission settles `done` → `stopReason: "end_turn"` and
  the answer is committed (assert fake `commit` received the AssistantEntry).
- `unanswered` settlement → throws internal error carrying the reason
  (reliability item 4: never fake success).
- Client cancel (`cancelPrompt` / abort) → `stopReason: "cancelled"`.
- Supersession: second prompt aborts the first controller; the first call
  resolves `cancelled`, the second resolves normally.
- Watchdog timeout → `cancelled` (needs `PROMPT_TIMEOUT_MS` injectable; see
  §5). Use a small value (e.g. 50 ms) via env var in a child process, or the
  injected option.
- `newSession`: `harness.root` hanging → bounded error, not a hang
  (exercises `withTimeout` through the agent).

### 4.5 `src/runtime.ts` / `src/main.ts` — not unit tested (Phase 4)
- `runtime.ts` is wiring (SQLite, providers) — covered indirectly by the smoke
  scripts. Skip.
- `main.ts` does arg parsing at module top level with side effects (exit,
  logger mutation). Optional small refactor: extract `parseArgs` into a pure
  exported function and unit-test defaults (`model`, `prompt`, flags) if we ever
  change CLI semantics. Low priority.

## 5. Small refactors required (seams)

1. Export `mapModel` from `lmstudio.ts` (or rely on global fetch mocking —
   then no change needed).
2. Make `PROMPT_TIMEOUT_MS` / `NEW_SESSION_TIMEOUT_MS` overridable per
   instance (constructor option or exported setter) so watchdog tests don't
   need a 120 s wait.
3. Nothing else — `AcpAgent` already takes `Harness`/`Context` via constructor,
   which is the seam we need.

## 6. Phases & effort

| Phase | Scope | Est. |
|---|---|---|
| 1 | ✅ **Done** — `node:test` wiring, `npm test`/`typecheck:test` scripts, tests tsconfig; ported `wait.test.mjs` → `tests/wait.test.ts` (6 cases kept, incl. the child-process exit probe); new `tests/log.test.ts` (11 cases); smoke scripts moved to `scripts/smoke/` (relative imports fixed); 3 pre-existing `src/` lint errors fixed (behavior-preserving) | ~0.5 day |
| 2 | ✅ **Done** — `tests/lmstudio.test.ts` (10 cases) with per-test `globalThis.fetch` mocking via `t.mock.method`; no `src/` changes needed | ~0.5 day |
| 3 | ✅ **Done** — `tests/acp-agent.test.ts` (11 cases) + `tests/helpers/fakes.ts`; `AcpAgent` constructor gained an optional `AcpAgentTimeouts` third arg (defaults unchanged: env-backed consts) | ~1–1.5 days |
| 4 | Optional `main.ts` arg-parsing extraction; wire `npm test` into any CI; coverage report if desired | ~0.5 day |

## 7. Acceptance criteria

- `npm test` runs all unit tests, exits non-zero on failure, total runtime < 15 s.
- No unit test requires LM Studio, network, or a live agent; smoke scripts
  remain the only things that need those.
- `npm run typecheck` and `npm run lint` pass with tests included.
- The six existing `wait.test.mjs` assertions still pass in the new home.

## 8. Phase 1 implementation notes

- **Phase 1 status: complete.** `npm test` → 17/17 pass, ~3 s. `npm run lint`,
  `npm run typecheck`, `npm run typecheck:test`, `npm run build` all clean.
- Behaviors pinned by `tests/log.test.ts` that are arguably quirks (flagged,
  not changed): `describeError(undefined)` returns `""`; truncated cause
  chains still append one stringified error after the `...truncated` marker.
- Pre-existing `src/` lint errors fixed behavior-preservingly: `log.ts`
  (`no-base-to-string` disable comment), `main.ts` (`require-await` disable
  comment — `view.start` requires a `Promise<void>` callback), `runtime.ts`
  (`History` → `_History`).

## 9. Phase 2 implementation notes

- **Phase 2 status: complete.** `npm test` → 27/27 pass (17 Phase 1 + 10 new),
  still ~3 s. `lint`, `typecheck`, `typecheck:test`, `build` all clean.
- **No seam was needed** (plan §5.1): everything in `lmstudio.ts` is exercised
  through the exported `getLMStudioModels()` with `t.mock.method(globalThis,
  "fetch")`, auto-restored per test. `mapModel`/`fetchModels` stay private.
- The 5 s abort deadline is tested without waiting: `t.mock.timers.enable`
  + `tick(5_000)` against a signal-aware fetch mock; asserts the
  `"LM Studio request timed out"` wrapper with the `AbortError` cause attached.
- Real `Response` objects are used for fixtures (avoids fake-Response typing
  friction between tsc and ESLint); expected-error tests keep `log.error`
  output out of the report via an async stderr silencer.
- Pinned current behavior: `getLMStudioModels()` hardcodes an
  `Authorization: bearer bleh` header (the env-var auth is commented out in
  `src/lmstudio.ts`) — deliberately *not* asserted, so wiring up real auth
  won't break tests.

## 10. Phase 3 implementation notes

- **Phase 3 status: complete.** `npm test` → 38/38 pass (17 Phase 1 + 10
  Phase 2 + 11 ACP), still ~3 s. `lint`, `typecheck`, `typecheck:test`,
  `build` all clean.
- **Seam used (plan §5.2):** `AcpAgent`'s constructor takes an optional
  third arg `AcpAgentTimeouts { promptTimeoutMs?, newSessionTimeoutMs? }`;
  defaults fall back to the env-backed module consts, so production behavior
  is unchanged. Tests inject tiny timeouts (50 ms) instead of sleeping.
- **Fakes** (`tests/helpers/fakes.ts`) implement only the surface the agent
  touches: `Harness.root`, `Conversation.{id,submit,commit,abort}`,
  `submission.wait` ("settle" or "abort"-on-signal behavior), and the
  `AgentContext.notify` channel. Real `BACKGROUND_CONTEXT` from chord is
  used as the agent's `Context` — the real `withAbortSignal` plumbing works
  with it, so the "abort" wait behavior observes a genuine abort signal.
- **Pinned actual behavior:** `newSession` converts *every* `harness.root`
  failure — including the watchdog's `WaitTimeoutError` — into a JSON-RPC
  internal error (code -32603) whose message embeds the original error text.
- Covered: initialize shape; newSession id format + bounded hang; unknown
  session → invalidParams (-32602); happy path (commit + streamed chunk);
  unanswered → internal error with `{reason}` data (never a fake end_turn);
  client cancel → `cancelled`; supersession (first cancelled, second
  completes); watchdog expiry → `cancelled`; unknown-session cancel is a
  no-op. Logging silenced per-file via a module-level `process.stderr.write`
  patch.