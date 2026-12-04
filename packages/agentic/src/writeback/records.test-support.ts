// The stores the live `WritebackRecords` reads, in memory: mameko's tables over `node:sqlite` and an R2-like bucket.
import { DatabaseSync } from "node:sqlite";
import type { D1Binding } from "../local/store.ts";
import type { ArtifactObjects } from "./records.ts";

/** mameko's `placements`, `executors` and `model_calls` columns the records read, over `node:sqlite`. */
export const recordsDb = (): D1Binding & { readonly exec: (sql: string) => void } => {
  const db = new DatabaseSync(":memory:");
  db.exec(`create table mameko_placements (execution_id text primary key, state text not null, epoch integer not null,
    executor_id text, accepted_epoch integer)`);
  db.exec("create table mameko_executors (executor_id text primary key, kind text not null)");
  db.exec("create table intake_records (execution_id text primary key, inputs_json text not null)");
  db.exec("create table mameko_model_calls (call_id text primary key, execution_id text not null)");
  return {
    exec: (sql) => db.exec(sql),
    prepare: (query) => ({
      bind: (...values) => ({
        run: async () => db.prepare(query).run(...(values as (string | number | null)[])),
        all: async () => ({
          results: db.prepare(query).all(...(values as (string | number | null)[])),
        }),
      }),
    }),
  };
};

/** An R2-like bucket over a map; `reads` lists each key whose bytes were read. */
export const memoryBucket = (): ArtifactObjects & {
  readonly objects: Map<string, Uint8Array>;
  readonly reads: string[];
} => {
  const objects = new Map<string, Uint8Array>();
  const reads: string[] = [];
  return {
    objects,
    reads,
    get: async (key) => {
      const bytes = objects.get(key);
      return bytes === undefined
        ? null
        : {
            size: bytes.byteLength,
            arrayBuffer: async () => {
              reads.push(key);
              return bytes.slice().buffer as ArrayBuffer;
            },
          };
    },
  };
};

export const artifactPath = (executionId: string, epoch: number, name: string) =>
  `artifact/${executionId}/${epoch}/${name}`;
