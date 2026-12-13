/**
 * Shared model resolution for every entry point (the one-shot CLI in
 * src/main.ts and the ACP agent in src/acp.ts), so the CLI default and
 * ACP sessions cannot drift apart.
 */
export const DEFAULT_MODEL_ID = "qwen/qwen4-35b-a3b";

/**
 * Resolve the model id used for a session: the `PAL_MODEL_ID` env var wins
 * as an explicit override, otherwise the shared default applies. Sessions
 * always carry a model when one is configurable — conformance requirements
 * ACP-PROMPT-001/003 expect every `session/prompt` to resolve successfully,
 * and a model-less session settles every turn instantly as unanswered.
 */
export function resolveModelId(): string {
  const env = process.env.PAL_MODEL_ID?.trim();
  return env ? env : DEFAULT_MODEL_ID;
}