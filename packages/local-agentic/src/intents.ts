// The intents one local execution returns, collected in order and keyed `run:<step>:<index>` as mameko's runner keys
// them (MAMEKO-RUN-074), then written beside the journal so `fd local apply` can apply them later.
import { RecipeIntents } from "@fractalboxdev/flare-dispatch-agentic";
import { Layer, Schema, Effect } from "effect";

export const LocalIntent = Schema.Struct({
  key: Schema.String,
  kind: Schema.String,
  payload: Schema.Unknown,
});
export type LocalIntent = typeof LocalIntent.Type;

/** The intents one execution has returned so far. */
export interface IntentLog {
  readonly intents: LocalIntent[];
}

export const intentLog = (): IntentLog => ({ intents: [] });

/** Appends one intent under `run:<step>:<index>`, the index counting earlier intents of the same step. */
export const appendIntent = (log: IntentLog, step: string, kind: string, payload: unknown) => {
  const index = log.intents.filter((i) => i.key.startsWith(`run:${step}:`)).length;
  log.intents.push({ key: `run:${step}:${index}`, kind, payload });
};

/** `RecipeIntents` into the execution's intent log. */
export const intentLogLayer = (log: IntentLog): Layer.Layer<RecipeIntents> =>
  Layer.succeed(RecipeIntents, {
    append: (step, kind, payload) => Effect.sync(() => appendIntent(log, step, kind, payload)),
  });
