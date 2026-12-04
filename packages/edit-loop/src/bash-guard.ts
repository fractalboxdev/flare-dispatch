// The `PreToolUse` hook of `fd-edit-loop`'s `Bash` tool (specs/runs/agentic.md FD-AGT-122). Claude Code approves the
// allowed commands by rule, and its permission check also lets a command carry a redirection or a chained command
// that writes inside the checkout. This hook blocks every `Bash` call whose command is not, character for character,
// one of the permitted commands. It reads the hook input on stdin and the permitted commands, a JSON list, from the
// file its argument names; exit 2 blocks the call.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Whether `command` is exactly one of `permitted`. */
export const permitted = (permitted: unknown, command: unknown): boolean =>
  Array.isArray(permitted) && typeof command === "string" && permitted.includes(command);

/** File tools stay in the editable checkout and never follow aliases into workspace policy or git metadata. */
export const permittedPath = (checkout: string, path: unknown): boolean => {
  if (typeof path !== "string") return false;
  try {
    const root = realpathSync(checkout);
    const rel = relative(root, resolve(root, path));
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
    const parts = rel.split(sep).filter(Boolean);
    if (parts.some((p) => p.toLowerCase() === ".git")) return false;
    let file = root;
    for (const part of parts) {
      file = join(file, part);
      try {
        const stat = lstatSync(file);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) return false;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
};

const patternWithinCheckout = (pattern: unknown) =>
  typeof pattern !== "string" ||
  (!isAbsolute(pattern) &&
    !pattern.split(/[\\/]/).some((p) => p === ".." || p.toLowerCase() === ".git"));

if (process.argv[1]?.endsWith("bash-guard.ts")) {
  // Exit 2 blocks the call; any other failing exit is non-blocking, so every failure path ends in 2.
  process.on("uncaughtException", () => process.exit(2));
  process.on("unhandledRejection", () => process.exit(2));
  let verdict = false;
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += String(chunk);
    const input = JSON.parse(raw) as {
      tool_name?: string;
      tool_input?: {
        command?: unknown;
        file_path?: unknown;
        path?: unknown;
        pattern?: unknown;
        glob?: unknown;
      };
    } | null;
    if (input?.tool_name === undefined || input.tool_name === "Bash") {
      const list = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as unknown;
      verdict = permitted(list, input?.tool_input?.command);
    } else if (["Read", "Edit", "Write", "Glob", "Grep"].includes(input.tool_name)) {
      const tool = input.tool_input;
      verdict =
        process.argv[3] !== undefined &&
        permittedPath(process.argv[3], tool?.file_path ?? tool?.path ?? ".") &&
        patternWithinCheckout(tool?.glob) &&
        (input.tool_name !== "Glob" || patternWithinCheckout(tool?.pattern));
    }
  } catch {
    verdict = false;
  }
  if (!verdict)
    console.error("fd-edit-loop: this tool call is outside the permitted workspace or commands");
  process.exit(verdict ? 0 : 2);
}
