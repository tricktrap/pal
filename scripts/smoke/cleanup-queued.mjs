// Aborts all QUEUED submissions left behind by test runs (pal inbox debris).
//
// SAFETY: run ONLY when no PAL session is active on this database — i.e., not
// while `npm run dev` / an ACP agent / a CLI prompt is running. Opening the
// harness performs crash-recovery (running tasks -> pending), which can
// interfere with a live session. The checks below are a backstop, not a
// substitute: they refuse to act when live work is visible.
//
// Usage: node cleanup-queued.mjs
import { initializeHarness } from "../../dist/runtime.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { log } from "../../dist/log.js";

const context = BACKGROUND_CONTEXT;
const harness = await initializeHarness(context);

let exitCode = 0;
try {
  const inspection = await harness.inspect(context);
  log.info("inspection", { scheduling: inspection.scheduling, tasks: inspection.tasks.length });
  for (const sub of inspection.submissions) {
    log.debug("submission", { id: sub.id, conversationId: sub.conversationId, status: sub.status });
  }

  const queued = inspection.submissions.filter((s) => s.status === "queued");
  const placed = inspection.submissions.filter((s) => s.status === "placed");

  if (placed.length > 0) {
    log.warn("refusing: placed submission(s) present — a live (or crashed) session holds the conversation", {
      placed: placed.map((s) => s.id),
    });
    exitCode = 2;
  } else if (queued.length === 0) {
    log.info("nothing to do — no queued submissions");
  } else {
    for (const sub of queued) {
      const result = await harness.abortSubmission(sub.id, context, sub.conversationId);
      log.info("aborted queued submission", { id: sub.id, conversationId: sub.conversationId, result });
    }
  }
} finally {
  await harness.close(context);
}
process.exit(exitCode);
