// The cloud edit loop's command, environment and verdict (specs/runs/agentic.md FD-AGT-121 to FD-AGT-128). The gate
// image's `fd-edit-loop` runs the pinned Claude Code headless in the job's checkout with the restrictions of
// `fd local`'s loop (FD-AGT-116): no user, project or local settings, file tools confined to the checkout, no MCP
// server, no web tool, and `Bash` only as the exact commands the recipe permits. It reaches models through one route,
// the control plane's Messages route under the egress proxy, which attaches the execution's per-lease token; the job
// holds no credential (FD-AGT-010).

/** The model the loop names for every call; the Messages route serves it from the `transform` tier (FD-MDL-071). */
export const EDIT_LOOP_MODEL = "claude-sonnet-5-5";

/** The tools the loop always has. */
export const EDIT_LOOP_FILE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"] as const;

/** What the loop never has: the web tools, and `git`, whose `--output` writes any path and which Claude Code would approve read-only. */
export const EDIT_LOOP_DENIED = ["WebFetch", "WebSearch", "Bash(git:*)"] as const;

/**
 * The value the loop sends where Claude Code requires a credential. The egress proxy drops the header it produces and
 * attaches the execution's per-lease token, so the real credential never enters the job (FD-AGT-010).
 */
export const CREDENTIAL_PLACEHOLDER = "fd-egress-attached";

/** The environment variable that names the exact commands the recipe permits, as a JSON array of strings. */
export const COMMANDS_ENV = "FD_EDIT_LOOP_COMMANDS";

/** The environment variable that carries the control plane's model route, `<origin>/v1/model/completions`. */
export const GATEWAY_ENV = "FD_MODEL_GATEWAY_URL";

/** The exit code of a call with an argument the loop does not know. */
export const EXIT_USAGE = 2;

export const USAGE = "usage: fd-edit-loop [--no-shell | --version]";

/**
 * The loop's arguments: `--version`, which prints the pinned Claude Code's version, and `--no-shell`, which gives
 * Claude Code the file tools alone even where `FD_EDIT_LOOP_COMMANDS` names commands. Any other argument is refused.
 */
export const parseArgs = (
  argv: readonly string[],
): { readonly version: boolean; readonly noShell: boolean } | null => {
  let version = false;
  let noShell = false;
  for (const arg of argv) {
    if (arg === "--version") version = true;
    else if (arg === "--no-shell") noShell = true;
    else return null;
  }
  return { version, noShell };
};

/** The exit code of a loop that cannot work: the recipe concludes `infra: edit loop unavailable` (FD-AGT-067). */
export const EXIT_UNAVAILABLE = 127;

/**
 * The base URL Claude Code appends `/v1/messages` to, from the lease's completions route: the route's own prefix,
 * `<origin>/v1/model`. None for a URL that is not an `https` or `http` URL ending in `/completions`.
 */
export const anthropicBaseUrl = (gatewayUrl: string | undefined): string | undefined => {
  if (gatewayUrl === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(gatewayUrl);
  } catch {
    return undefined;
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    !url.pathname.endsWith("/completions")
  )
    return undefined;
  return `${url.origin}${url.pathname.slice(0, -"/completions".length)}`;
};

/**
 * The permitted commands the environment names, each held to one exact command: a rule that carries a wildcard, a
 * parenthesis or a newline would match more than the command it names. Empty where it names none; null where the value
 * is not a list of such commands.
 */
export const permittedCommands = (raw: string | undefined): readonly string[] | null => {
  if (raw === undefined || raw === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !Array.isArray(value) ||
    !value.every(
      (c) =>
        typeof c === "string" &&
        c.trim() !== "" &&
        !/[*()\n\r]/.test(c) &&
        !/^\s*git(\s|$)/.test(c),
    )
  )
    return null;
  return value as string[];
};

/**
 * The permission rules that allow the file tools that write, each confined to the checkout: an absolute path rule, `//`
 * and the path, so a write outside the checkout needs an approval that print mode never gives.
 */
export const checkoutRules = (checkout: string): readonly string[] => [
  `Edit(/${checkout}/**)`,
  `Write(/${checkout}/**)`,
];

/** How long the hook may run before Claude Code gives up on it. */
export const GUARD_TIMEOUT_SECONDS = 10;

/** A path the hook command line holds unquoted: letters, digits and path punctuation alone. */
const SAFE_PATH = /^[A-Za-z0-9_\-./]+$/;

/**
 * Every file tool is checked against the physical checkout and every Bash call against the exact commands.
 * The hook rejects symlink aliases, git metadata, redirection and chained commands.
 */
export const guardSettings = (guard: {
  readonly node: string;
  readonly script: string;
  readonly permittedFile: string;
  readonly checkout: string;
}): string => {
  for (const path of [guard.node, guard.script, guard.permittedFile, guard.checkout])
    if (!SAFE_PATH.test(path)) throw new Error("a hook path holds a character that needs quoting");
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash|Read|Edit|Write|Glob|Grep",
          hooks: [
            {
              type: "command",
              timeout: GUARD_TIMEOUT_SECONDS,
              command: `${guard.node} --experimental-strip-types --no-warnings ${guard.script} ${guard.permittedFile} ${guard.checkout}`,
            },
          ],
        },
      ],
    },
  });
};

/**
 * Claude Code's arguments: print mode, restricted, file tools and the permitted commands alone. The permission mode is
 * `default`, with no prompts, so a tool call that no rule allows is denied; the rules allow the checkout's writes
 * (`checkoutRules`) and each permitted command, and `settings` names the file of `guardSettings` where there are commands.
 */
export const editLoopArgs = (
  commands: readonly string[],
  checkout: string,
  settings?: string,
): readonly string[] => [
  ...(settings === undefined ? [] : ["--settings", settings]),
  "-p",
  "--model",
  EDIT_LOOP_MODEL,
  "--restricted",
  "--strict-mcp-config",
  "--tools",
  [...EDIT_LOOP_FILE_TOOLS, ...(commands.length === 0 ? [] : ["Bash"])].join(","),
  "--permission-mode",
  "default",
  "--permission-prompts",
  "none",
  "--allowedTools",
  [...checkoutRules(checkout), ...commands.map((c) => `Bash(${c})`)].join(" "),
  "--disallowedTools",
  EDIT_LOOP_DENIED.join(" "),
  "--no-session-persistence",
  "--output-format",
  "json",
];

/** Where the image's entry places the CA certificate the Containers runtime mounts for HTTPS interception (FD-EXEC-103). */
export const TRUSTED_CA = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";

/**
 * The CA certificate file Claude Code trusts beside its own roots: the one the loop's environment names, else the
 * runtime's, where that file exists. It is a public certificate, so passing its path leaks no credential.
 */
export const extraCaOf = (
  base: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string | undefined => {
  const named = base["NODE_EXTRA_CA_CERTS"];
  if (named !== undefined && named !== "") return named;
  return exists(TRUSTED_CA) ? TRUSTED_CA : undefined;
};

/** The variables of the loop's own environment that Claude Code may read. */
const PASSED_ENV = ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ", "USER"] as const;

/**
 * Claude Code's environment: the allowlisted variables of `base`, its configuration and home in `configDir`, the
 * model route as its API base with the placeholder credential, every model name the one the route serves, and no
 * update check, telemetry or other traffic beyond the model route.
 */
export const editLoopEnv = (
  base: NodeJS.ProcessEnv,
  options: { readonly baseUrl: string; readonly configDir: string; readonly extraCa?: string },
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSED_ENV) if (base[key] !== undefined) env[key] = base[key];
  return {
    ...env,
    ...(options.extraCa === undefined ? {} : { NODE_EXTRA_CA_CERTS: options.extraCa }),
    HOME: options.configDir,
    CLAUDE_CONFIG_DIR: options.configDir,
    ANTHROPIC_BASE_URL: options.baseUrl,
    ANTHROPIC_AUTH_TOKEN: CREDENTIAL_PLACEHOLDER,
    ANTHROPIC_MODEL: EDIT_LOOP_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: EDIT_LOOP_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: EDIT_LOOP_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: EDIT_LOOP_MODEL,
    ANTHROPIC_SMALL_FAST_MODEL: EDIT_LOOP_MODEL,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192",
    MAX_THINKING_TOKENS: "0",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_BUG_COMMAND: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  };
};

/** The words of a Claude Code error result that mean the loop cannot work here: its credential or its TLS trust fails. */
const UNAVAILABLE_RESULT =
  /certificate|UNABLE_TO_VERIFY|SELF_SIGNED|TLS|SSL|Unable to connect to API|not logged in|\/login|invalid api key|authentication|unauthori[sz]ed/i;

/**
 * The loop's exit code from Claude Code's result: 0 for a success result; 127, unavailable, where the process did not
 * start or its JSON result marks an authentication or TLS failure; 1 for any other error result, such as a refused
 * request or an exhausted allowance, which the recipe's check judges; and Claude Code's own code otherwise, never 126 or
 * 127, which a recipe reads as unavailable.
 */
export const exitCodeOf = (result: {
  readonly started: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
}): number => {
  if (!result.started) return EXIT_UNAVAILABLE;
  try {
    const parsed = JSON.parse(result.stdout) as {
      is_error?: unknown;
      api_error_status?: unknown;
      result?: unknown;
    } | null;
    if (parsed?.is_error === true) {
      const status = parsed.api_error_status;
      return status === 401 ||
        (typeof parsed.result === "string" && UNAVAILABLE_RESULT.test(parsed.result))
        ? EXIT_UNAVAILABLE
        : 1;
    }
  } catch {
    // A result that is not JSON leaves the verdict to the exit code.
  }
  if (result.exitCode === null) return 1;
  return result.exitCode === 126 || result.exitCode === 127 ? 1 : result.exitCode;
};
