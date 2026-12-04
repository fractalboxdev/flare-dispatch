// The GitHub services of one isolate. With the App's id and key, `githubLiveLayer` serves every read and the applier
// of every GitHub kind. A `development` deployment without them reads the captured repository of `dev-repository.ts`.
// Any other deployment without them has no GitHub reads: each fails `GithubUncredentialed`, and nothing is applied.
// The API's configuration and links by their own entries: the package's index loads its D1 and Durable Object Layers.
import {
  ApiConfig,
  apiConfigFromEnv,
  ConfigInvalid,
  type ApiConfigShape,
} from "@fractalboxdev/flare-dispatch-api/config";
import { executionLinks } from "@fractalboxdev/flare-dispatch-api/links";
import { statementLinks } from "@fractalboxdev/flare-dispatch-api/statements";
import { statementRecordOf } from "@fractalboxdev/flare-dispatch-api/statements-live";
import {
  d1LogAppendStore,
  gateReleasePublish,
  LogAppendStore,
  parseProvenanceKey,
  publicJwkOf,
  StatementLogged,
  StatementLoggedFailed,
  type ProvenancePublicKey,
} from "@fractalboxdev/flare-dispatch-cache";
import { d1KeyHistoryStore } from "@fractalboxdev/flare-dispatch-cache/provenance-policy";
import {
  ConcludeFacts,
  ConcludeFactsUnavailable,
  conclusionFactsOf,
  GithubRead,
  GithubUncredentialed,
  GithubUnexpected,
  githubLiveLayer,
  insertProvenanceRefresh,
  installationQuotaObjectLayer,
  ReleaseProvenance,
  RunRecordUnread,
  SideOutputConfig,
  type ExecutionRun,
  type ReleaseGateAnswer,
  d1CommentWrites,
  type AppOptions,
} from "@fractalboxdev/flare-dispatch-github";
import { agenticClosesDuplicates, agenticLabels } from "@fractalboxdev/flare-dispatch-agentic";
import { d1IntakeStore, IntakeStore } from "@fractalboxdev/flare-dispatch-intake";
import { APP_BINDINGS, unsetBindings } from "@fractalboxdev/flare-dispatch-ops";
import type { ActuatorRateLimit, Actuators, AlarmPort } from "@fractalboxdev/mameko-ports";
import { Effect, Layer } from "effect";
import {
  apiEnvOf,
  concludeKindOf,
  profileOf,
  recordsUrlOf,
  type ControlPlaneEnv,
} from "./config.ts";
import {
  devFile,
  devRepositoryOf,
  repositoryConfidentiality,
  type DevRepository,
} from "./dev-repository.ts";

/** `fetch` as a plain function: workerd refuses it called as a method of another object. */
export const boundFetch: typeof fetch = (input, init) => fetch(input, init);

/** The deploy's App: its id, private key and slug. */
export interface DeployedApp extends AppOptions {
  readonly slug: string;
}

/** The App, when the deploy holds its id, slug and private key. */
export const appOptionsOf = (env: ControlPlaneEnv): DeployedApp | undefined =>
  // The ops package's `APP_BINDINGS`, which the deploy stage's composition check reads too (FD-ARCH-039).
  unsetBindings(env, APP_BINDINGS).length > 0
    ? undefined
    : {
        appId: env.GITHUB_APP_ID as string,
        privateKeyPem: env.GITHUB_APP_PRIVATE_KEY as string,
        slug: env.GITHUB_APP_SLUG as string,
        fetch: boundFetch,
      };

/** The App's bot login, `<app slug>[bot]`: the author of every commit, comment and pull request the App writes. */
export const botLoginOf = (app: DeployedApp) => `${app.slug}[bot]`;

/**
 * The App's bot login, which intake matches a release pull request's author against (FD-INT-066); undefined on a
 * deploy without the App, so intake recognises no release pull request.
 */
export const appLoginOf = (env: ControlPlaneEnv): string | undefined => {
  const app = appOptionsOf(env);
  return app === undefined ? undefined : botLoginOf(app);
};

/**
 * `records.url` and the verdict record signing key, which the `verdictRecord` applier posts and signs each record with
 * (FD-GH-098); undefined where the overlay sets no `records.url` or the deploy holds no signing key, so every record row
 * is refused rather than sent unsigned.
 */
export const recordsEndpointOf = (env: ControlPlaneEnv) => {
  const url = recordsUrlOf(env);
  const secret = env.RECORDS_SIGNING_KEY?.trim();
  return url === undefined || secret === undefined || secret === ""
    ? undefined
    : { url, secret: env.RECORDS_SIGNING_KEY as string };
};

/**
 * The run of an execution, from mameko's executions row, with the labels the agentic catalogue declares for it and
 * whether it closes issues as duplicates (FD-GH-106); null for an execution with no row.
 */
export const executionRunOf =
  (db: ControlPlaneEnv["DB"]) =>
  (executionId: string): Effect.Effect<ExecutionRun | null, RunRecordUnread> =>
    Effect.tryPromise({
      try: () =>
        db.prepare("select run from mameko_executions where id = ?").bind(executionId).all(),
      catch: (cause) => new RunRecordUnread({ reason: String(cause) }),
    }).pipe(
      Effect.map(({ results }) => {
        const row = results[0] as { readonly run: string } | undefined;
        return row === undefined
          ? null
          : {
              run: row.run,
              labels: agenticLabels(row.run),
              closesDuplicates: agenticClosesDuplicates(row.run),
            };
      }),
    );

/**
 * The identity the App commits as, the Slack and records endpoints where the deploy names them, and each execution's
 * run as mameko's executions row records it.
 */
export const sideOutputLayer = (env: ControlPlaneEnv, app: DeployedApp) => {
  const login = botLoginOf(app);
  const records = recordsEndpointOf(env);
  return Layer.succeed(SideOutputConfig, {
    runOf: executionRunOf(env.DB),
    commentWrites: d1CommentWrites(env.DB),
    appBot: {
      login,
      name: login,
      email: `${app.appId}+${login}@users.noreply.github.com`,
    },
    slack:
      env.SLACK_URL === undefined || env.SLACK_SECRET === undefined
        ? undefined
        : { url: env.SLACK_URL, secret: env.SLACK_SECRET },
    ...(records === undefined ? {} : { records }),
    fetch: boundFetch,
  });
};

/**
 * The link configuration a check run's log link is minted under: the API's, at the deploy's `PUBLIC_ORIGIN`. A deploy
 * that names no public origin, or whose API configuration is invalid, writes no details link, since a tick has no
 * request origin to fall back on.
 */
export const linkConfigOf = (env: ControlPlaneEnv): ApiConfigShape | undefined => {
  const origin = env.PUBLIC_ORIGIN?.trim();
  if (origin === undefined || origin === "") return undefined;
  const config = apiConfigFromEnv(apiEnvOf(env), origin);
  return config instanceof ConfigInvalid ? undefined : config;
};

/**
 * The facts of an execution's conclusion: the intake record beside mameko's execution, placement and reservation rows,
 * with the log viewer link carrying a link token minted for a check run (FD-GH-013, FD-GH-015), the links of each
 * provenance statement recorded for the execution (FD-PROV-042), and a repository's confidentiality mode as
 * `repositoryConfidentiality` reads it (FD-GH-019).
 */
export const concludeFactsLayer = (env: ControlPlaneEnv) =>
  Layer.effect(
    ConcludeFacts,
    Effect.gen(function* () {
      const store = yield* IntakeStore;
      const statements = d1LogAppendStore(env.DB as unknown as D1Database);
      const links = linkConfigOf(env);
      const confidentiality = repositoryConfidentiality(env);
      return {
        confidentialCompute: (repo: string) => confidentiality(repo) === "confidential-compute",
        of: (executionId: string) =>
          Effect.gen(function* () {
            const record = yield* store
              .conclusionFacts(executionId)
              .pipe(
                Effect.catchTag("StoreUnavailable", ({ message }) =>
                  Effect.fail(new ConcludeFactsUnavailable({ message })),
                ),
              );
            if (record === null) return null;
            const detailsUrl =
              links === undefined
                ? undefined
                : (yield* executionLinks(executionId, "check-run").pipe(
                    Effect.provideService(ApiConfig, links),
                  )).logs_url;
            const facts = conclusionFactsOf(record, detailsUrl);
            if (links === undefined) return facts;
            const provenance = yield* statements
              .forExecution(executionId)
              .pipe(
                Effect.catchTag("LogAppendStoreFailed", ({ message }) =>
                  Effect.fail(new ConcludeFactsUnavailable({ message })),
                ),
              );
            return provenance.length === 0
              ? facts
              : {
                  ...facts,
                  details: {
                    ...facts.details,
                    provenance: provenance.map((intent) =>
                      statementLinks(links.publicOrigin, statementRecordOf(intent)),
                    ),
                  },
                };
          }),
      };
    }),
  ).pipe(Layer.provide(d1IntakeStore(env.DB)));

/**
 * What the log-append drain tells once a statement's append succeeds: an execution with a conclusion row gets a
 * `check.conclude` row of the profile's kind that renders its summary again with the statement's links (FD-PROV-042).
 * A failed insert retries the append.
 */
export const statementLoggedLayer = (env: ControlPlaneEnv) =>
  Layer.succeed(StatementLogged, {
    notify: (statement, now) =>
      insertProvenanceRefresh(env.DB, concludeKindOf(profileOf(env)), statement, now).pipe(
        Effect.asVoid,
        Effect.catchTag("ProvenanceRefreshUnavailable", ({ message }) =>
          Effect.fail(new StatementLoggedFailed({ message })),
        ),
      ),
  });

/**
 * The provenance keys a release statement may be signed with: the key the `PROVENANCE_KEY` secret holds, which the
 * cloud builder signs with, and every provenance key in the control plane's key history, retired keys included.
 */
const provenanceKeysOf = (env: ControlPlaneEnv, db: D1Database) =>
  Effect.gen(function* () {
    const active = parseProvenanceKey(apiEnvOf(env).PROVENANCE_KEY);
    const recorded = yield* d1KeyHistoryStore(db).entries("provenance");
    const keys = new Map<string, ProvenancePublicKey>(
      recorded.map((entry) => [entry.kid, { ...entry.jwk, kid: entry.kid }]),
    );
    if (active !== undefined) keys.set(active.kid, publicJwkOf(active));
    return [...keys.values()];
  });

/**
 * The release provenance gate the `release.publish` applier calls before it publishes a draft (FD-PROV-062,
 * FD-PROV-063): the release execution's log-append intents in D1, checked under the provenance keys.
 */
export const releaseProvenanceLayer = (env: ControlPlaneEnv) => {
  const db = env.DB as unknown as D1Database;
  const statements = d1LogAppendStore(db);
  return Layer.succeed(ReleaseProvenance, {
    gate: ({ artifacts }) =>
      Effect.gen(function* () {
        const keys = yield* provenanceKeysOf(env, db);
        yield* gateReleasePublish(artifacts, keys);
        return { _tag: "admitted" } satisfies ReleaseGateAnswer;
      }).pipe(
        Effect.provideService(LogAppendStore, statements),
        Effect.catchTags({
          ReleasePublishRefused: ({ reason, artifact }) =>
            Effect.succeed<ReleaseGateAnswer>({ _tag: "refused", reason, artifact }),
          LogAppendStoreFailed: ({ message }) =>
            Effect.succeed<ReleaseGateAnswer>({
              _tag: "unavailable",
              reason: `statements: ${message}`,
            }),
          PolicyStoreFailed: ({ message }) =>
            Effect.succeed<ReleaseGateAnswer>({
              _tag: "unavailable",
              reason: `key history: ${message}`,
            }),
        }),
      ),
  });
};

/**
 * The quota of every limit key: its `InstallationQuota` object, so each isolate's applier calls for one installation
 * take their permits from one ledger (FD-ARCH-003).
 */
export const sharedQuota = (env: Pick<ControlPlaneEnv, "INSTALLATION_QUOTA">) =>
  installationQuotaObjectLayer((limitKey) =>
    env.INSTALLATION_QUOTA.get(env.INSTALLATION_QUOTA.idFromName(limitKey)),
  );

/**
 * Every GitHub service under the App's authority, over the shared quota, with the release provenance gate in the
 * appliers' reach; built once per isolate.
 */
export const appServices = (
  env: ControlPlaneEnv,
  app: DeployedApp,
  alarms: Layer.Layer<AlarmPort>,
) =>
  githubLiveLayer(app, sharedQuota(env)).pipe(
    Layer.provide(
      Layer.mergeAll(
        sideOutputLayer(env, app),
        alarms,
        concludeFactsLayer(env),
        releaseProvenanceLayer(env),
      ),
    ),
  );

export type AppServices = Layer.Success<ReturnType<typeof appServices>>;
export type { Actuators, ActuatorRateLimit };

const unknown = (what: string) =>
  Effect.fail(new GithubUnexpected({ message: `the captured repository does not hold ${what}` }));

/** The captured repository's reads: its own facts answer, every other read fails. */
export const devGithubRead = (dev: DevRepository) => {
  const ours = (repo: string) => repo.toLowerCase() === dev.repository.toLowerCase();
  const uncredentialed = (repo: string) => Effect.fail(new GithubUncredentialed({ repo }));
  return Layer.succeed(GithubRead, {
    installation: (repo) => (ours(repo) ? Effect.succeed(dev.installation) : uncredentialed(repo)),
    file: (repo, path, ref) => {
      if (!ours(repo)) return uncredentialed(repo);
      if (ref !== dev.head) return unknown(`${path} at ${ref}`);
      const text = devFile(dev, path);
      return text === undefined
        ? unknown(path)
        : Effect.succeed(
            text === null ? null : { size: new TextEncoder().encode(text).byteLength, text },
          );
    },
    defaultBranch: (repo) =>
      ours(repo) ? Effect.succeed(dev.default_branch) : uncredentialed(repo),
    fullName: (repo) => (ours(repo) ? Effect.succeed(dev.repository) : uncredentialed(repo)),
    visibility: (repo) =>
      !ours(repo)
        ? uncredentialed(repo)
        : dev.visibility === undefined
          ? unknown("its visibility")
          : Effect.succeed(dev.visibility),
    branchHead: (repo, branch) =>
      !ours(repo)
        ? uncredentialed(repo)
        : branch === dev.default_branch
          ? Effect.succeed(dev.head)
          : unknown(`the head of ${branch}`),
    openPulls: (repo) => (ours(repo) ? unknown("pull requests") : uncredentialed(repo)),
    checkRuns: (repo) => (ours(repo) ? unknown("check runs") : uncredentialed(repo)),
    requiredChecks: (repo) => (ours(repo) ? unknown("branch rules") : uncredentialed(repo)),
    refProtected: (repo) => (ours(repo) ? unknown("rulesets") : uncredentialed(repo)),
    permission: (repo) => (ours(repo) ? unknown("collaborator permissions") : uncredentialed(repo)),
    labelledIssues: (repo) => (ours(repo) ? unknown("issues") : uncredentialed(repo)),
    labeledEvents: (repo) => (ours(repo) ? unknown("issue events") : uncredentialed(repo)),
    pullsFromBranch: (repo) => (ours(repo) ? unknown("pull requests") : uncredentialed(repo)),
    repositories: () => unknown("an installation's repositories"),
  });
};

/** No App: every read fails, since no installation serves any repository (FD-GH-003). */
export const noGithubRead = Layer.succeed(GithubRead, {
  installation: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  file: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  defaultBranch: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  fullName: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  visibility: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  branchHead: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  openPulls: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  checkRuns: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  requiredChecks: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  refProtected: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  permission: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  labelledIssues: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  labeledEvents: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  pullsFromBranch: (repo) => Effect.fail(new GithubUncredentialed({ repo })),
  repositories: (installation) =>
    Effect.fail(new GithubUncredentialed({ repo: `installation ${installation}` })),
});

/** The reads of a deploy without the App. */
export const readsWithoutApp = (env: ControlPlaneEnv) => {
  const dev = devRepositoryOf(env);
  return dev === undefined ? noGithubRead : devGithubRead(dev);
};
