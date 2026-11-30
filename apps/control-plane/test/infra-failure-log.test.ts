// The pool controller logs the reason of an infrastructure failure a lease reports: the channel requeues the execution
// as `infra-retry` and keeps no reason (MAMEKO-ADM-083).
import { describe, expect, it } from "vitest";
import { infraFailureOf } from "../src/durable-objects.ts";

const result = (outcome: unknown) =>
  JSON.stringify({ type: "exec.result", id: "1", execution_id: "01JEX", epoch: 4, outcome });

describe("an infrastructure failure's log line", () => {
  it("MAMEKO-ADM-083 names the execution, epoch and reason of an `infra:` failure, and nothing else", () => {
    expect(
      infraFailureOf(result({ outcome: "failure", reason: "infra: CheckoutFailed: 403" })),
    ).toEqual({ executionId: "01JEX", epoch: 4, reason: "infra: CheckoutFailed: 403" });
    expect(infraFailureOf(result({ outcome: "failure", reason: "tests failed" }))).toBeNull();
    expect(infraFailureOf(result({ outcome: "success" }))).toBeNull();
    expect(infraFailureOf(JSON.stringify({ type: "exec.heartbeat", id: "2" }))).toBeNull();
    expect(infraFailureOf('{"type":"exec.result",')).toBeNull();
    expect(infraFailureOf(new ArrayBuffer(4))).toBeNull();
  });
});
