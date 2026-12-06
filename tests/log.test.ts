// Unit tests for the JSON-lines logger (src/log.ts).
// Pure logic — no harness, no SQLite, no live session — safe to run anytime.
import { spawn } from "node:child_process";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { describeError, log } from "../src/log.js";

describe("describeError", () => {
  test("renders a single Error as Name: message", () => {
    assert.equal(describeError(new Error("boom")), "Error: boom");
  });

  test("renders the full cause chain in order", () => {
    const err = new Error("a", { cause: new Error("b", { cause: new Error("c") }) });
    assert.equal(describeError(err), "Error: a <- caused by Error: b <- caused by Error: c");
  });

  test("renders a non-Error cause after the chain", () => {
    const err = new Error("a", { cause: "root cause" });
    assert.equal(describeError(err), "Error: a <- caused by root cause");
  });

  test("renders a bare non-Error thrown value", () => {
    assert.equal(describeError("oops"), "oops");
    assert.equal(describeError(null), "null");
    // Quirk pinned: `undefined` renders as "" — the trailing push is guarded
    // by `cur !== undefined`, so nothing is appended.
    assert.equal(describeError(undefined), "");
  });

  test("an Error with an empty message falls back to its name", () => {
    assert.equal(describeError(new Error("")), "Error");
  });

  test("truncates cause chains longer than 10 entries", () => {
    // Build a chain of 13 errors (12 wrappers around "root").
    let err: unknown = new Error("root");
    for (let i = 0; i < 12; i++) err = new Error(`wrap${i}`, { cause: err });
    const s = describeError(err);
    assert.ok(s.includes("...(cause chain truncated)"), `s=${s}`);
    // The chain is cut short, not fully rendered: 10 entries + marker + the
    // one remaining error stringified after the break (current log.ts
    // behavior: the post-loop `String(cur)` push still runs).
    assert.ok(s.split(" <- caused by ").length <= 12, `s=${s}`);
    assert.ok(!s.includes("root <-"), `chain not truncated: ${s}`);
  });
});

describe("log", () => {
  // Capture everything the logger writes to stderr during a call.
  const restore: Array<() => void> = [];
  afterEach(() => {
    while (restore.length) restore.pop()?.();
  });

  function captureStderr(fn: () => void): string[] {
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    const fake = function (this: void, chunk: unknown): boolean {
      lines.push(String(chunk));
      return true;
    };
    process.stderr.write = fake;
    restore.push(() => {
      process.stderr.write = original;
    });
    try {
      fn();
    } finally {
      restore.pop()?.();
    }
    return lines;
  }

  test("filters lines below the active level", () => {
    log.setLevel("error");
    const lines = captureStderr(() => {
      log.debug("dbg");
      log.info("inf");
      log.warn("wrn");
      log.error("err");
    });
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]!) as { level: string; msg: string };
    assert.equal(rec.level, "error");
    assert.equal(rec.msg, "err");
  });

  test("emits debug lines once the level is lowered", () => {
    log.setLevel("debug");
    const lines = captureStderr(() => {
      log.debug("dbg");
    });
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]!) as { level: string };
    assert.equal(rec.level, "debug");
  });

  test("each line is single-line JSON with ts, level, msg and fields", () => {
    log.setLevel("debug");
    const lines = captureStderr(() => {
      log.info("hello", { count: 3 });
    });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.endsWith("\n"), true);
    const rec = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(typeof rec.ts, "string");
    assert.ok(!Number.isNaN(Date.parse(rec.ts as string)));
    assert.equal(rec.level, "info");
    assert.equal(rec.msg, "hello");
    assert.equal(rec.count, 3);
  });

  test("a non-serializable field never throws (falls back to a plain line)", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    log.setLevel("debug");
    const lines = captureStderr(() => {
      log.error("bad field", { circular });
    });
    // JSON.stringify fails before anything is written, so only the plain-text
    // fallback line is emitted — and it still identifies level and message.
    assert.equal(lines.length, 1, `lines=${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /^\[log\] error bad field\n$/);
  });

  test("LOG_LEVEL env var sets the initial threshold (child process)", async () => {
    // The threshold is computed at module load, so the env var must be set
    // before the import — hence a real child process per case.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const probe = join(root, "tests", ".probe-log.mjs");
    await writeFile(
      probe,
      'import { log } from "../src/log.js";\nlog.debug("dbg");\nlog.info("inf");\n',
    );
    try {
      const run = (env: Record<string, string>): Promise<string> =>
        new Promise((resolve, reject) => {
          const proc = spawn(process.execPath, ["--import", "tsx", probe], {
            cwd: root,
            env: { ...process.env, ...env },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let err = "";
          proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
          proc.on("error", reject);
          proc.on("close", () => resolve(err));
        });

      const withDebug = await run({ LOG_LEVEL: "debug" });
      const levelsDebug = withDebug.trim().split("\n").map((l) => (JSON.parse(l) as { level: string }).level);
      assert.deepEqual(levelsDebug, ["debug", "info"]);

      const withInfo = await run({ LOG_LEVEL: "info" });
      const levelsInfo = withInfo.trim().split("\n").map((l) => (JSON.parse(l) as { level: string }).level);
      assert.deepEqual(levelsInfo, ["info"]);

      // Garbage level falls back to the "info" default.
      const withGarbage = await run({ LOG_LEVEL: "nonsense" });
      const levelsGarbage = withGarbage.trim().split("\n").map((l) => (JSON.parse(l) as { level: string }).level);
      assert.deepEqual(levelsGarbage, ["info"]);
    } finally {
      await rm(probe, { force: true });
    }
  });
});