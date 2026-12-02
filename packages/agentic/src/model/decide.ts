// A decide call through the model gateway (specs/model-gateway.md § Decide calls): one text and a set of single-choice
// questions, each a closed set of options with a description. A model entry whose `api` is `decide`, such as Workers
// AI's Clef, answers the questions natively with a choice and per-option probabilities. A chat entry answers the same
// call from its rendered messages. Either way the gateway answers the call's `text` as one flat JSON object from
// question id to the chosen option, so a recipe parses one shape whichever entry served it.
import { Schema } from "effect";

/** The most questions one decide call holds; Clef's limit. */
export const DECIDE_MAX_QUESTIONS = 64;

export const DecideQuestion = Schema.Struct({
  type: Schema.Literal("choice"),
  instructions: Schema.String,
  /** Option to description; the answer is one of the options. */
  criteria: Schema.Record(Schema.String, Schema.String),
});
export type DecideQuestion = typeof DecideQuestion.Type;

export const DecideRequest = Schema.Struct({
  /** The text the questions are about. */
  state: Schema.String,
  questions: Schema.Record(Schema.String, DecideQuestion),
});
export type DecideRequest = typeof DecideRequest.Type;

/** One answered question: the chosen option, and the model's confidence and per-option probabilities where it gives them. */
export interface DecideAnswer {
  readonly choice: string;
  readonly confidence?: number;
  readonly probabilities?: Readonly<Record<string, number>>;
}

/** Whether a decide request is well formed: 1 to 64 questions, each with at least two options. */
export const decideProblem = (request: DecideRequest): string | undefined => {
  const ids = Object.keys(request.questions);
  if (ids.length === 0 || ids.length > DECIDE_MAX_QUESTIONS)
    return `a decide call holds 1 to ${DECIDE_MAX_QUESTIONS} questions`;
  for (const id of ids)
    if (Object.keys(request.questions[id]!.criteria).length < 2)
      return `question ${id} lists fewer than two options`;
  return undefined;
};

/**
 * The chat messages a chat entry answers a decide call from: the questions and their options in the system message,
 * the state in the user message, and a request for one JSON object from question id to option.
 */
export const decideMessages = (
  request: DecideRequest,
): readonly { readonly role: "system" | "user"; readonly content: string }[] => {
  const lines = [
    "Answer each question about the text with exactly one of its options.",
    "Reply with one JSON object from question id to the chosen option, and nothing else.",
    "",
  ];
  for (const [id, q] of Object.entries(request.questions)) {
    lines.push(`Question ${JSON.stringify(id)}: ${q.instructions}`);
    for (const [option, description] of Object.entries(q.criteria))
      lines.push(`  ${JSON.stringify(option)}: ${description}`);
  }
  return [
    { role: "system", content: lines.join("\n") },
    { role: "user", content: request.state },
  ];
};

/** The answers as the call's text: one flat JSON object from question id to the chosen option. */
export const decideText = (answers: Readonly<Record<string, DecideAnswer>>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, a.choice])));

const ChoiceAnswer = Schema.Struct({
  choice: Schema.String,
  confidence: Schema.optionalKey(Schema.Number),
  probabilities: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
});

/**
 * A native decide answer's `answers`, keeping only the questions the request asked whose choice is one of the
 * question's options; `undefined` when the body holds no answers.
 */
export const nativeAnswers = (
  request: DecideRequest,
  output: unknown,
): Readonly<Record<string, DecideAnswer>> | undefined => {
  const raw = (output as { answers?: unknown } | null)?.answers;
  if (raw === null || typeof raw !== "object") return undefined;
  const answers: Record<string, DecideAnswer> = {};
  for (const [id, q] of Object.entries(request.questions)) {
    const decoded = Schema.decodeUnknownOption(ChoiceAnswer)((raw as Record<string, unknown>)[id]);
    if (decoded._tag === "None" || !Object.hasOwn(q.criteria, decoded.value.choice)) continue;
    answers[id] = decoded.value;
  }
  return answers;
};
