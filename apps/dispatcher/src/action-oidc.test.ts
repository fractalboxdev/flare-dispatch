import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../../actions/flare-dispatch-action/dispatch.sh", import.meta.url),
);
const run = (program: string, env: Record<string, string> = {}) =>
  spawnSync("bash", ["-c", `source "$SCRIPT"; trap cleanup EXIT; ${program}`], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SCRIPT: script,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token?api-version=2",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-credential",
      ...env,
    },
  });
const fakeCurl = `curl() {
  local output='' auth='' url='' arg
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --output|-o) output="$2"; shift 2 ;;
      --header) auth="$(cat "\${2#@}")"; shift 2 ;;
      https://*) url="$1"; shift ;;
      *) shift ;;
    esac
  done
  if [[ "$url" == https://oidc.example/* ]]; then
    [ "$url" = 'https://oidc.example/token?api-version=2&audience=flare-dispatch' ] || return 20
    [ "$auth" = 'Authorization: Bearer fixture-request-credential' ] || return 21
    printf '%s' '{"value":"fixture.payload.signature"}' >"$output"
  else
    [ "$auth" = 'Authorization: Bearer fixture.payload.signature' ] || return 22
    printf '%s' '{"executionId":"fixture-execution"}' >"$output"
    printf '202'
  fi
};`;

describe("dispatch action OIDC request", () => {
  it("requests the fixed audience with the runner credential and sends the ID token alongside HMAC", () => {
    const result = run(`${fakeCurl} main`, {
      INPUT_RUN: "offload-test",
      INPUT_ENDPOINT: "https://dispatcher.example",
      INPUT_HMAC_SECRET: "fixture-shared",
      GITHUB_REPOSITORY: "owner/test-repo",
      GITHUB_SHA: "a".repeat(40),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("executionId=fixture-execution");
    expect(result.stdout + result.stderr).not.toContain("fixture.payload.signature");
    expect(result.stdout + result.stderr).not.toContain("fixture-request-credential");
  });
  it.each(["ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"])(
    "fails with permission guidance when %s is missing",
    (field) => {
      const result = run("request_oidc_token", { [field]: "" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("id-token: write");
    },
  );
  it("fails closed on a token-request error without printing its response", () => {
    const result = run("curl() { return 22; }; request_oidc_token");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("OIDC token request failed");
  });
  it("rejects malformed token responses without printing their contents", () => {
    const result = run(
      `${fakeCurl.replace('{"value":"fixture.payload.signature"}', '{"value":"malformed-sensitive-value"}')} request_oidc_token`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("malformed");
    expect(result.stdout + result.stderr).not.toContain("malformed-sensitive-value");
  });
});
