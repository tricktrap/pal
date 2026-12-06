import { spawn } from "node:child_process";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(args, env, waitMs = 4000) {
  const proc = spawn("npx", ["tsx", "src/main.ts", "-a", ...args], { cwd: process.cwd(), shell: true, env: { ...process.env, ...env } });
  let out = "";
  proc.stderr.on("data", (d) => (out += d));
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n");
  await sleep(waitMs);
  proc.kill();
  await sleep(200);
  return out;
}

const base = { ts: null };
let fail = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) fail++; };

// 1) default (no -v, no LOG_LEVEL): debug suppressed, info+ present
const out1 = await run([], {});
check("default: no debug lines", !out1.includes('"level":"debug"'));
check("default: info lines present", out1.includes('"level":"info"'));

// 2) LOG_LEVEL=debug env var: debug present
const out2 = await run([], { LOG_LEVEL: "debug" });
check("LOG_LEVEL=debug: debug lines present", out2.includes('"level":"debug"'));

// 3) LOG_LEVEL=warn: info/debug suppressed
const out3 = await run([], { LOG_LEVEL: "warn" });
check("LOG_LEVEL=warn: no info lines", !out3.includes('"level":"info"'));
check("LOG_LEVEL=warn: no debug lines", !out3.includes('"level":"debug"'));

// 4) --verbose wins: debug present
const out4 = await run(["-v"], {});
check("--verbose: debug lines present", out4.includes('"level":"debug"'));

process.exit(fail ? 1 : 0);
