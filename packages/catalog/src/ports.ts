// The services a gate recipe reaches beyond `GateExec` and `GithubRead`. A recipe emits its intents through mameko's
// `Intents`, which the runner serves. mameko names `Artifact`, `Cache` and `Children` as capabilities too
// (`CAPABILITIES` in mameko-run) but serves none of them yet, so each is an FD-owned interface that an executor kind's
// Layer backs.
import { Cache, LocalContent } from "@fractalboxdev/mameko-run";
import { Context, Effect, Layer, Schema } from "effect";
import type { Outcome } from "./reasons.ts";

export class ArtifactUploadFailed extends Schema.TaggedError<ArtifactUploadFailed>()(
  "ArtifactUploadFailed",
  { name: Schema.String, detail: Schema.String },
) {}

/** The execution's artifact store. */
export class GateArtifacts extends Context.Service<
  GateArtifacts,
  {
    readonly upload: (name: string, bytes: Uint8Array) => Effect.Effect<void, ArtifactUploadFailed>;
  }
>()("@fractalboxdev/flare-dispatch-catalog/GateArtifacts") {}

/**
 * Artifacts on the device's local content store for the execution's tenant scope. The store keys bytes by digest only,
 * so the job's log records each artifact's name beside its digest. A put the store refuses fails the upload, which
 * leaves the verdict unchanged (FD-GATE-012).
 */
export const localContentArtifacts: Layer.Layer<GateArtifacts, never, LocalContent> = Layer.effect(
  GateArtifacts,
  Effect.gen(function* () {
    const content = yield* LocalContent;
    return {
      upload: (name, bytes) =>
        content.put(bytes).pipe(
          Effect.mapError((e) => new ArtifactUploadFailed({ name, detail: e.reason })),
          Effect.tap((digest) =>
            Effect.sync(() => process.stderr.write(`[artifact] ${name} ${digest}\n`)),
          ),
          Effect.asVoid,
        ),
    };
  }),
);

/** A cache entry a manifest names: its key and the workspace paths it holds. */
export interface CacheEntry {
  readonly key: string;
  readonly paths: readonly string[];
}

/**
 * The cache in the namespaces the control plane assigned to the execution. An executor kind builds this Layer from the
 * lease's `cache_namespaces`, so no run input or job can name a namespace (FD-GATE-015, FD-CACHE-016).
 */
export class GateCache extends Context.Service<
  GateCache,
  {
    /** Answers whether the entry restored; a miss leaves the workspace as it was. */
    readonly restore: (entry: CacheEntry, workspace: string) => Effect.Effect<boolean>;
    readonly save: (entry: CacheEntry, workspace: string) => Effect.Effect<void>;
  }
>()("@fractalboxdev/flare-dispatch-catalog/GateCache") {}

/** Cache transfers run outside the job as the executor; its next command receives restored files' job ownership. */
export const containerGateCache = Layer.effect(
  GateCache,
  Effect.gen(function* () {
    const cache = yield* Cache;
    return {
      restore: (entry: CacheEntry) =>
        cache.restore(entry.key, ".").pipe(
          Effect.catchTags({
            StoreUnavailable: () => Effect.succeed(false),
            CacheCorrupt: () => Effect.succeed(false),
          }),
        ),
      save: (entry: CacheEntry) =>
        cache.save(entry.key, entry.paths).pipe(
          Effect.catchTags({
            StoreUnavailable: () => Effect.void,
            CacheNamespaceDenied: () => Effect.void,
          }),
        ),
    };
  }),
);

/** A child execution's end as the parent reads it: an outcome, or none recorded. */
export type ChildVerdict =
  | { readonly _tag: "Recorded"; readonly outcome: Outcome }
  | { readonly _tag: "NoVerdict" };

/** The child execution a matrix parent requests for one job. */
export interface ChildRequest {
  readonly key: string;
  /** `<parent dedup key>/<job key>`, so a replay of the parent creates no second job (FD-GATE-031). */
  readonly dedupKey: string;
  readonly run: string;
  readonly input: unknown;
  /** The class the job runs at, where it differs from the parent's. */
  readonly className?: string;
  /** The check the job reports under, where the matrix sets `checkPerJob` (FD-GATE-046). */
  readonly checkName?: string;
}

export interface ChildHandle {
  readonly key: string;
  readonly executionId: string;
}

export class ChildStartFailed extends Schema.TaggedError<ChildStartFailed>()("ChildStartFailed", {
  key: Schema.String,
  detail: Schema.String,
}) {}

/** A discovery job's end: its exit code and stdout, or an outcome that ended it before an exit. */
export type DiscoveryResult =
  | { readonly _tag: "Exited"; readonly code: number; readonly output: string }
  | { readonly _tag: "Ended"; readonly outcome: Outcome };

/**
 * A parent's child executions. Each child has its own placement, execution lease, hold and workspace (FD-GATE-030);
 * the parent itself makes no sandbox call (FD-GATE-045).
 */
export class MatrixChildren extends Context.Service<
  MatrixChildren,
  {
    readonly start: (request: ChildRequest) => Effect.Effect<ChildHandle, ChildStartFailed>;
    readonly await: (handle: ChildHandle) => Effect.Effect<ChildVerdict>;
    /** Cancels through mameko's cancellation path (FD-GATE-042). */
    readonly cancel: (handle: ChildHandle) => Effect.Effect<void>;
    /** Runs a discovery command on one commit as a job and answers its stdout (FD-GATE-048). */
    readonly discover: (request: ChildRequest) => Effect.Effect<DiscoveryResult, ChildStartFailed>;
  }
>()("@fractalboxdev/flare-dispatch-catalog/MatrixChildren") {}

export class ScanBundleUnreadable extends Schema.TaggedError<ScanBundleUnreadable>()(
  "ScanBundleUnreadable",
  { digest: Schema.String, detail: Schema.String },
) {}

/**
 * The scan bundle as the deploy stored it: the bytes of `cas/<digest>` in the deployment's content-addressed store, or
 * `null` where no such object exists (specs/runs/gate.md FD-GATE-100, FD-GATE-102). The store answers bytes as read;
 * the recipe checks them against the digest it asked for.
 */
export class ScanBundleStore extends Context.Service<
  ScanBundleStore,
  {
    readonly read: (digest: string) => Effect.Effect<Uint8Array | null, ScanBundleUnreadable>;
  }
>()("@fractalboxdev/flare-dispatch-catalog/ScanBundleStore") {}

export class AdvisorySnapshotUnreadable extends Schema.TaggedError<AdvisorySnapshotUnreadable>()(
  "AdvisorySnapshotUnreadable",
  { ecosystem: Schema.String, detail: Schema.String },
) {}

/**
 * An ecosystem's advisory snapshot as the control plane recorded it: the SHA-256 of its OSV `all.zip` archive in
 * `cas/<digest>`, and the archive's `Last-Modified` time in epoch ms (specs/runs/gate.md § Security gate).
 */
export interface AdvisorySnapshot {
  readonly ecosystem: string;
  readonly digest: string;
  readonly lastModified: number;
}

/**
 * The control-plane store's advisory snapshots: an ecosystem's recorded snapshot, or `null` where none is recorded
 * (FD-GATE-106, FD-GATE-107).
 */
export class AdvisorySnapshots extends Context.Service<
  AdvisorySnapshots,
  {
    readonly read: (
      ecosystem: string,
    ) => Effect.Effect<AdvisorySnapshot | null, AdvisorySnapshotUnreadable>;
  }
>()("@fractalboxdev/flare-dispatch-catalog/AdvisorySnapshots") {}

export class ScannerVersionUnknown extends Schema.TaggedError<ScannerVersionUnknown>()(
  "ScannerVersionUnknown",
  { scanner: Schema.String, detail: Schema.String },
) {}

/**
 * What the gate image holds: each scanner's version as the binary reports it (FD-GATE-105), and the binaries its
 * `/etc/flare-dispatch/scan-tools` file lists (FD-GATE-109). An image without that file lists no binary, so every
 * baseline check fails its precondition.
 */
export class ScanImage extends Context.Service<
  ScanImage,
  {
    readonly scannerVersion: (scanner: string) => Effect.Effect<string, ScannerVersionUnknown>;
    readonly scanTools: Effect.Effect<readonly string[]>;
  }
>()("@fractalboxdev/flare-dispatch-catalog/ScanImage") {}
