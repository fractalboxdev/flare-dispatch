// The `PreToolUse` hook of `fd-edit-loop`'s `Bash` tool (specs/runs/agentic.md FD-AGT-122). Claude Code approves the
// allowed commands by rule, and its permission check also lets a command carry a redirection or a chained command
// that writes inside the checkout. This hook blocks every `Bash` call whose command is not, character for character,
// one of the permitted commands. It reads the hook input on stdin and the permitted commands, a JSON list, from the
// file its argument names; exit 2 blocks the call.
import { readFileSync } from "node:fs";

/** Whether `command` is exactly one of `permitted`. */
export const permitted = (permitted: unknown, command: unknown): boolean =>
  Array.isArray(permitted) && typeof command === "string" && permitted.includes(command);

if (process.argv[1]?.endsWith("bash-guard.ts")) {
  // Exit 2 blocks the call; any other failing exit is non-blocking, so every failure path ends in 2.
  process.on("uncaughtException", () => process.exit(2));
  process.on("unhandledRejection", () => process.exit(2));
  let verdict = false;
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += String(chunk);
    const list = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as unknown;
    const input = JSON.parse(raw) as { tool_input?: { command?: unknown } } | null;
    verdict = permitted(list, input?.tool_input?.command);
  } catch {
    verdict = false;
  }
  if (!verdict) console.error("fd-edit-loop: this command is not one of the permitted commands");
  process.exit(verdict ? 0 : 2);
}
