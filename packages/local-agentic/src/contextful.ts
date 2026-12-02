// The repository's context store as local mode reads it: SQL through `contextful query --json`, run in the project
// directory with no credential, and ranked retrieval through `corpus.retrieve` on `contextful mcp`, which takes the
// project's read token. Over it: `IssuesRead` over the issues table, `PlanningContext` over the specs and commits
// tables, and `Retrieval` over specs and commits (specs/runs/agentic.md § Local recipes).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  IssuesRead,
  PlanningContext,
  ReadFailed,
  Retrieval,
  RetrievalFailed,
  type CommitLine,
  type OpenIssue,
  type OpenItem,
  type RetrievedPassage,
  type SpecSection,
} from "@fractalboxdev/flare-dispatch-agentic";
import { Context, Effect, Layer, Schema } from "effect";
import { LocalProcess, processDetail } from "./process.ts";

export class ContextfulFailed extends Schema.TaggedError<ContextfulFailed>()("ContextfulFailed", {
  detail: Schema.String,
}) {}

/** One answer of `contextful query --json`: column names and rows of cells. */
export interface QueryAnswer {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly truncated: boolean;
}

const QueryJson = Schema.Struct({
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.Unknown)),
  truncated: Schema.optionalKey(Schema.Boolean),
});
const decodeQuery = Schema.decodeUnknownOption(Schema.fromJsonString(QueryJson));

/** The context store of one project. */
export class Contextful extends Context.Service<
  Contextful,
  {
    readonly query: (sql: string) => Effect.Effect<QueryAnswer, ContextfulFailed>;
    readonly retrieve: (input: {
      readonly query: string;
      readonly tables: readonly string[];
      readonly limit: number;
    }) => Effect.Effect<readonly RetrievedRow[], ContextfulFailed>;
  }
>()("@fractalboxdev/flare-dispatch-local-agentic/Contextful") {}

/** One row `corpus.retrieve` ranks: its table, its columns and the snippet it matched. */
export interface RetrievedRow {
  readonly table: string;
  readonly row: Readonly<Record<string, unknown>>;
  readonly snippet: string;
}

export interface ContextfulConfig {
  /** The project directory, which holds `contextful.toml` and `.contextful/`. */
  readonly dir: string;
  /** The `contextful` executable; `contextful` on PATH by default. */
  readonly command?: string;
  readonly env: NodeJS.ProcessEnv;
}

const QUERY_TIMEOUT_MS = 120_000;

/** The rows of an answer as records keyed by column name. */
export const records = (
  answer: Pick<QueryAnswer, "columns" | "rows">,
): readonly Record<string, unknown>[] =>
  answer.rows.map((row) => Object.fromEntries(answer.columns.map((c, i) => [c, row[i]])));

const RetrieveText = Schema.Struct({
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.Unknown)),
});
const decodeRetrieve = Schema.decodeUnknownOption(Schema.fromJsonString(RetrieveText));

/** The ranked rows of one `corpus.retrieve` tool result's text. */
export const retrievedRows = (text: string): readonly RetrievedRow[] | null => {
  const decoded = decodeRetrieve(text);
  if (decoded._tag === "None") return null;
  return records(decoded.value).map((r) => ({
    table: String(r["_table"] ?? ""),
    row:
      typeof r["_row"] === "object" && r["_row"] !== null
        ? (r["_row"] as Record<string, unknown>)
        : {},
    snippet: typeof r["_snippet"] === "string" ? r["_snippet"] : "",
  }));
};

/** The JSON-RPC lines of one MCP session that initializes and calls `corpus.retrieve` once. */
export const retrieveSession = (args: Readonly<Record<string, unknown>>) =>
  [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fd-local", version: "0.0.1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "corpus.retrieve", arguments: args },
    },
  ]
    .map((m) => JSON.stringify(m))
    .join("\n") + "\n";

/** The text of the `corpus.retrieve` answer among an MCP session's output lines, or the error it reports. */
export const retrieveAnswer = (stdout: string): { text: string } | { error: string } => {
  for (const line of stdout.split("\n")) {
    let m: { id?: unknown; result?: unknown; error?: unknown };
    try {
      m = JSON.parse(line) as typeof m;
    } catch {
      continue;
    }
    if (m.id !== 2) continue;
    if (m.error !== undefined) return { error: JSON.stringify(m.error).slice(0, 300) };
    const result = m.result as { content?: { text?: unknown }[]; isError?: unknown } | undefined;
    const text = result?.content?.[0]?.text;
    if (result?.isError === true) return { error: String(text ?? "tool error").slice(0, 300) };
    if (typeof text === "string") return { text };
  }
  return { error: "no answer to corpus.retrieve" };
};

const readOptional = (path: string) =>
  Effect.promise(() =>
    readFile(path, "utf8").then(
      (t) => t.trim(),
      () => undefined,
    ),
  );

/**
 * `Contextful` over the `contextful` executable in the project directory. A query that exits non-zero or answers text
 * that does not decode is `ContextfulFailed`. Retrieval reads `CONTEXTFUL_TOKEN` and `CONTEXTFUL_ISSUER_PUBKEY`, else
 * the project's `.contextful/read.token` and `.contextful/issuer.pub.txt`, and is `ContextfulFailed` without them.
 */
export const contextfulLayer = (
  config: ContextfulConfig,
): Layer.Layer<Contextful, never, LocalProcess> =>
  Layer.effect(
    Contextful,
    Effect.gen(function* () {
      const processes = yield* LocalProcess;
      const command = config.command ?? "contextful";
      return {
        query: (sql) =>
          Effect.gen(function* () {
            const r = yield* processes.run(command, ["query", "--json", sql], {
              cwd: config.dir,
              timeoutMs: QUERY_TIMEOUT_MS,
              env: config.env,
            });
            if (r.exitCode !== 0)
              return yield* new ContextfulFailed({
                detail: `contextful query exited ${r.exitCode ?? "unstarted"}: ${processDetail(r)}`,
              });
            const decoded = decodeQuery(r.stdout.trim());
            if (decoded._tag === "None")
              return yield* new ContextfulFailed({ detail: "contextful query answered no table" });
            return { ...decoded.value, truncated: decoded.value.truncated ?? false };
          }),
        retrieve: (input) =>
          Effect.gen(function* () {
            const token =
              config.env["CONTEXTFUL_TOKEN"] ??
              (yield* readOptional(join(config.dir, ".contextful", "read.token")));
            const pubkey =
              config.env["CONTEXTFUL_ISSUER_PUBKEY"] ??
              (yield* readOptional(join(config.dir, ".contextful", "issuer.pub.txt")));
            if (token === undefined || pubkey === undefined)
              return yield* new ContextfulFailed({ detail: "no contextful read token" });
            const r = yield* processes.run(command, ["mcp"], {
              cwd: config.dir,
              timeoutMs: QUERY_TIMEOUT_MS,
              stdin: retrieveSession({
                query: input.query,
                tables: input.tables,
                limit: input.limit,
              }),
              env: { ...config.env, CONTEXTFUL_TOKEN: token, CONTEXTFUL_ISSUER_PUBKEY: pubkey },
            });
            const answer = retrieveAnswer(r.stdout);
            if ("error" in answer)
              return yield* new ContextfulFailed({
                detail: `corpus.retrieve: ${answer.error}; ${processDetail(r, 200)}`,
              });
            const rows = retrievedRows(answer.text);
            if (rows === null)
              return yield* new ContextfulFailed({ detail: "corpus.retrieve answered no table" });
            return rows;
          }),
      };
    }),
  );

/** The table names of one repository's project (contextful's GitHub recipe names them by owner and repository). */
export const tablesOf = (repository: string) => {
  const suffix = repository.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return {
    issues: `issues_${suffix}`,
    commits: `github_commits_${suffix}`,
    specs: "specs_documents",
  };
};

const sqlString = (text: string) => `'${text.replaceAll("'", "''")}'`;

const str = (v: unknown) =>
  typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);

/** The labels cell of an issue row: a JSON array of names or of `{ name }` objects. */
export const labelNames = (cell: unknown): readonly string[] => {
  let v = cell;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  return Array.isArray(v)
    ? v.flatMap((l) =>
        typeof l === "string"
          ? [l]
          : typeof l === "object" &&
              l !== null &&
              typeof (l as { name?: unknown }).name === "string"
            ? [(l as { name: string }).name]
            : [],
      )
    : [];
};

const failedRead = (e: ContextfulFailed) =>
  new ReadFailed({ source: "contextful", detail: e.detail });

/** `IssuesRead` over the project's issues table: its open issues, newest first. */
export const contextfulIssuesReadLayer: Layer.Layer<IssuesRead, never, Contextful> = Layer.effect(
  IssuesRead,
  Effect.gen(function* () {
    const store = yield* Contextful;
    return {
      openIssues: (repository) =>
        store
          .query(
            `select number, title, body, author_login, author_association, labels, state_reason from ${tablesOf(repository).issues} where state = 'open' order by cast(number as integer) desc`,
          )
          .pipe(
            Effect.map((answer) =>
              records(answer).map((r): OpenIssue => ({
                number: Number(r["number"]),
                title: str(r["title"]),
                body: str(r["body"]),
                author: str(r["author_login"]) || "ghost",
                authorAssociation: str(r["author_association"]) || "NONE",
                labels: labelNames(r["labels"]),
                stateReason: r["state_reason"] === null ? null : str(r["state_reason"]) || null,
              })),
            ),
            Effect.mapError(failedRead),
          ),
    };
  }),
);

const TODO_LINE = /^\s*[-*]?\s*(TODO\([^)]+\):.*)$/;

/** The `TODO(<owner>):` lines of a spec section's text. */
export const todoLines = (text: string): readonly string[] =>
  text.split("\n").flatMap((l) => {
    const m = TODO_LINE.exec(l);
    return m?.[1] === undefined ? [] : [m[1].trim()];
  });

/** `PlanningContext` over the project's specs and commits tables. */
export const contextfulPlanningLayer = (
  repository: string,
): Layer.Layer<PlanningContext, never, Contextful> =>
  Layer.effect(
    PlanningContext,
    Effect.gen(function* () {
      const store = yield* Contextful;
      const tables = tablesOf(repository);
      const rows = (sql: string) =>
        Effect.map(store.query(sql), records).pipe(Effect.mapError(failedRead));
      return {
        roadmap: () =>
          rows(
            `select path, heading, text from ${tables.specs} where path = 'specs/roadmap.md' order by cast(ordinal as integer)`,
          ).pipe(
            Effect.flatMap((rs) =>
              rs.length === 0
                ? Effect.fail(
                    new ReadFailed({ source: "contextful", detail: "no specs/roadmap.md rows" }),
                  )
                : Effect.succeed(
                    rs.map((r): SpecSection => ({
                      path: str(r["path"]),
                      heading: str(r["heading"]),
                      text: str(r["text"]),
                    })),
                  ),
            ),
          ),
        openItems: () =>
          rows(
            `select path, text from ${tables.specs} where text like '%TODO(%' order by path, cast(ordinal as integer)`,
          ).pipe(
            Effect.map((rs) =>
              rs.flatMap((r) =>
                todoLines(str(r["text"])).map((line): OpenItem => ({ path: str(r["path"]), line })),
              ),
            ),
          ),
        recentCommits: (limit) =>
          rows(
            `select sha, committed_at, message from ${tables.commits} order by committed_at desc limit ${Math.max(1, Math.floor(limit))}`,
          ).pipe(
            Effect.map((rs) =>
              rs.map((r): CommitLine => ({
                sha: str(r["sha"]),
                committedAt: str(r["committed_at"]),
                subject: str(r["message"]).split("\n")[0] ?? "",
              })),
            ),
          ),
        specPaths: () =>
          rows(`select distinct path from ${tables.specs} order by path`).pipe(
            Effect.map((rs) => rs.map((r) => str(r["path"]))),
          ),
        requirementsPresent: (ids) => {
          const wanted = [...new Set(ids)].filter((id) => /^[A-Z][A-Z0-9-]*\d$/.test(id));
          if (wanted.length === 0) return Effect.succeed(new Set<string>());
          return rows(
            `select ${wanted.map((id, i) => `max(case when text like ${sqlString(`%${id}%`)} then 1 else 0 end) as c${i}`).join(", ")} from ${tables.specs}`,
          ).pipe(
            Effect.map((rs) => {
              const r = rs[0] ?? {};
              return new Set(wanted.filter((_, i) => Number(r[`c${i}`]) === 1));
            }),
          );
        },
      };
    }),
  );

/** Characters of a retrieved row's text a passage carries. */
export const PASSAGE_MAX_CHARS = 1500;

/** A retrieved row as a passage: a spec section by path and heading, a commit by subject. */
export const passageOf = (r: RetrievedRow): RetrievedPassage => {
  const row = r.row;
  const isCommit = typeof row["sha"] === "string";
  const text = str(isCommit ? row["message"] : row["text"]) || r.snippet;
  const url = str(row["url"] ?? row["html_url"]);
  return {
    source: r.table,
    title: isCommit
      ? `commit ${str(row["sha"]).slice(0, 7)}: ${text.split("\n")[0] ?? ""}`
      : `${str(row["path"])} § ${str(row["heading"])}`,
    text: text.slice(0, PASSAGE_MAX_CHARS),
    ...(url === "" ? {} : { url }),
  };
};

/** `Retrieval` through `corpus.retrieve` over the project's specs and commits tables. */
export const contextfulRetrievalLayer = (
  repository: string,
): Layer.Layer<Retrieval, never, Contextful> =>
  Layer.effect(
    Retrieval,
    Effect.gen(function* () {
      const store = yield* Contextful;
      const tables = tablesOf(repository);
      return {
        retrieve: (query, limit) =>
          store.retrieve({ query, tables: [tables.specs, tables.commits], limit }).pipe(
            Effect.map((rows) => rows.map(passageOf)),
            Effect.mapError((e) => new RetrievalFailed({ detail: e.detail })),
          ),
      };
    }),
  );
