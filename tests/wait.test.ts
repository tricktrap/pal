// Unit tests for the bounded-wait helper (src/wait.ts).
// Pure logic — no harness, no SQLite, no live session — safe to run anytime.
import { spawn } from "node:child_process";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { withTimeout, WaitTimeoutError } from "../src/wait.js";

describe("withTimeout", () => {
  test("resolves on time", async () => {
    const value = await withTimeout(delay(50).then(() => "ok"), 1_000);
    assert.equal(value, "ok");
  });

  test("rejects with WaitTimeoutError once the deadline passes", async () => {
    const never = new Promise<never>(() => {});
    const start = Date.now();
    const err = await withTimeout(never, 150).catch((e: unknown) => e);
    const elapsed = Date.now() - start;
    assert.ok(err instanceof WaitTimeoutError, `got ${String(err)}`);
    assert.ok(elapsed >= 140, `elapsed=${elapsed}ms`);
    assert.ok(elapsed < 1_000, `elapsed=${elapsed}ms`);
    assert.match((err as Error).message, /150ms/);
  });

  test("attaches the diagnostic result to the timeout error", async () => {
    const never = new Promise<never>(() => {});
    const err = await withTimeout(never, 100, () => ({ status: "queued" })).catch((e: unknown) => e);
    assert.ok(err instanceof WaitTimeoutError);
    assert.ok((err as Error).message.includes('"queued"'), `msg=${(err as Error).message}`);
  });

  test("never runs the diagnostic on success", async () => {
    let called = 0;
    await withTimeout(Promise.resolve(1), 500, () => {
      called++;
      return "x";
    });
    assert.equal(called, 0);
  });

  test("a hung diagnostic cannot delay the timeout (guarded)", async () => {
    const never = new Promise<never>(() => {});
    const start = Date.now();
    await withTimeout(never, 100, () => new Promise<never>(() => {})).catch(() => {});
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 3_500, `elapsed=${elapsed}ms`);
  });

  test("a fast success does not keep the process alive until the deadline", async () => {
    // The deadline timer must be cleared; otherwise the CLI would hang after
    // a successful prompt for the full timeout window. We probe with a real
    // child process so the event-loop drain is actually exercised.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const probe = join(root, "tests", ".probe-exit.mjs");
    await writeFile(
      probe,
      'import { withTimeout } from "../src/wait.js";\nawait withTimeout(Promise.resolve("x"), 60_000);\nconsole.log("done");\n',
    );
    const start = Date.now();
    let out = "";
    let exited: boolean | undefined;
    try {
      const proc = spawn(process.execPath, ["--import", "tsx", probe], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
      exited = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 15_000);
        proc.on("close", () => {
          clearTimeout(t);
          resolve(true);
        });
      });
    } finally {
      await rm(probe, { force: true });
    }
    const elapsed = Date.now() - start;
    assert.ok(exited, "child process did not exit within 15s");
    assert.ok(out.includes("done"), `out=${out.trim()}`);
    assert.ok(elapsed < 15_000, `elapsed=${elapsed}ms`);
  });
});