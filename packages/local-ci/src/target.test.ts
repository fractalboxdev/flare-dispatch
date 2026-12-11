import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import {
  captureRepository,
  isRepositoryName,
  originOf,
  parseGithubRemote,
  repositoryName,
  stepsFromManifest,
  targetRoot,
  targetStart,
} from "./target.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const fails = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

const manifest = (entry: unknown) => JSON.stringify({ version: 1, runs: [entry] });
const check = {
  recipe: "check",
  triggers: ["dispatch"],
  params: { steps: [{ label: "test", command: "make test", timeoutSec: 60 }] },
};

describe("targetStart [FD-IFC-121]", () => {
  it("takes --repo, resolved against the working directory", () => {
    expect(
      targetStart({ repo: Option.some("../other"), initCwd: undefined, cwd: "/home/tool/sub" }),
    ).toBe("/home/tool/other");
    expect(targetStart({ repo: Option.some("/abs/repo"), initCwd: "/invoked", cwd: "/x" })).toBe(
      "/abs/repo",
    );
  });
  it("resolves a relative --repo against the directory a package manager was invoked from", () => {
    expect(
      targetStart({
        repo: Option.some("../other"),
        initCwd: "/invoked/project",
        cwd: "/home/tool",
      }),
    ).toBe("/invoked/other");
  });
  it("takes the directory a package manager was invoked from over the working directory", () => {
    expect(
      targetStart({ repo: Option.none(), initCwd: "/invoked/project", cwd: "/home/tool" }),
    ).toBe("/invoked/project");
  });
  it("takes the working directory without --repo and without INIT_CWD", () => {
    expect(targetStart({ repo: Option.none(), initCwd: undefined, cwd: "/work/here" })).toBe(
      "/work/here",
    );
    expect(targetStart({ repo: Option.none(), initCwd: "", cwd: "/work/here" })).toBe("/work/here");
  });
});

describe("targetRoot and originOf [FD-IFC-121] [FD-IFC-122]", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "fd-target-test-")));
  const work = join(base, "work");
  const sub = join(work, "a", "b");
  const bare = join(base, "bare");
  mkdirSync(sub, { recursive: true });
  mkdirSync(bare);
  execFileSync("git", ["init", "-q"], { cwd: work });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("answers the git top level of a subdirectory", async () => {
    expect(await run(targetRoot(sub))).toBe(work);
  });
  it("stops on a directory outside any work tree", async () => {
    const error = await fails(targetRoot(bare));
    expect(error.detail).toContain("not inside a git work tree");
  });
  it("answers none for a work tree without an origin remote, then its URL", async () => {
    expect(Option.isNone(await run(originOf(work)))).toBe(true);
    execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/widget.git"], {
      cwd: work,
    });
    expect(await run(originOf(work))).toEqual(Option.some("git@github.com:acme/widget.git"));
  });
});

describe("parseGithubRemote [FD-IFC-122]", () => {
  it.each([
    ["https://github.com/acme/widget", "acme/widget"],
    ["https://github.com/acme/widget.git", "acme/widget"],
    ["https://github.com/acme/widget.git/", "acme/widget"],
    ["https://x-access-token:abc@github.com/acme/widget.git", "acme/widget"],
    ["git@github.com:acme/widget.git", "acme/widget"],
    ["git@github.com:acme/widget", "acme/widget"],
    ["ssh://git@github.com/acme/widget.git", "acme/widget"],
    ["https://github.com/acme/my.repo-name_2.git", "acme/my.repo-name_2"],
  ])("reads %s", (url, name) => {
    expect(parseGithubRemote(url)).toEqual(Option.some(name));
  });
  it.each([
    "https://gitlab.com/acme/widget.git",
    "git@gitlab.com:acme/widget.git",
    "https://github.com/acme",
    "https://github.com/acme/widget/extra",
    "/local/path/widget",
    "file:///local/path/widget",
    "",
  ])("rejects %s", (url) => {
    expect(Option.isNone(parseGithubRemote(url))).toBe(true);
  });
});

describe("repositoryName [FD-IFC-122]", () => {
  it("prefers --repository over the origin remote", async () => {
    const name = await run(
      repositoryName({
        flag: Option.some("acme/other"),
        origin: Option.some("git@github.com:acme/widget.git"),
      }),
    );
    expect(name).toBe("acme/other");
  });
  it("falls back to a GitHub origin", async () => {
    const name = await run(
      repositoryName({
        flag: Option.none(),
        origin: Option.some("https://github.com/acme/widget.git"),
      }),
    );
    expect(name).toBe("acme/widget");
  });
  it("says to pass --repository for a non-GitHub origin and for no origin", async () => {
    const other = await fails(
      repositoryName({
        flag: Option.none(),
        origin: Option.some("https://gitlab.com/acme/widget.git"),
      }),
    );
    expect(other.detail).toContain("--repository <owner>/<name>");
    const credentialed = await fails(
      repositoryName({
        flag: Option.none(),
        origin: Option.some("https://user:secret@gitlab.com/a/b.git"),
      }),
    );
    expect(credentialed.detail).not.toContain("secret");
    const none = await fails(repositoryName({ flag: Option.none(), origin: Option.none() }));
    expect(none.detail).toContain("--repository <owner>/<name>");
  });
  it("reads an ssh host alias that the ssh configuration resolves to github.com", async () => {
    const asked: string[] = [];
    const hostnameOf = (host: string) => {
      asked.push(host);
      return Effect.succeed(
        host === "github-work" ? Option.some("github.com") : Option.some("gitlab.com"),
      );
    };
    for (const origin of [
      "github-work:acme/widget.git",
      "git@github-work:acme/widget",
      "ssh://git@github-work/acme/widget.git",
      "ssh://github-work:2222/acme/widget/",
    ])
      expect(
        await run(repositoryName({ flag: Option.none(), origin: Option.some(origin), hostnameOf })),
      ).toBe("acme/widget");
    expect(new Set(asked)).toEqual(new Set(["github-work"]));
    const elsewhere = await fails(
      repositoryName({
        flag: Option.none(),
        origin: Option.some("gitlab-work:acme/widget.git"),
        hostnameOf,
      }),
    );
    expect(elsewhere.detail).toContain("--repository <owner>/<name>");
    const unresolved = await fails(
      repositoryName({
        flag: Option.none(),
        origin: Option.some("github-work:acme/widget.git"),
        hostnameOf: () => Effect.succeed(Option.none()),
      }),
    );
    expect(unresolved.detail).toContain("--repository <owner>/<name>");
  });
  it("asks ssh about no host that could read as an option or a path", async () => {
    const asked: string[] = [];
    const hostnameOf = (host: string) => {
      asked.push(host);
      return Effect.succeed(Option.some("github.com"));
    };
    for (const origin of ["-oProxyCommand=x:acme/widget", "/abs/path:acme/widget", "host:a/b/c"])
      await fails(repositoryName({ flag: Option.none(), origin: Option.some(origin), hostnameOf }));
    expect(asked).toEqual([]);
  });
  it("rejects a --repository that is not <owner>/<name>", async () => {
    for (const bad of ["widget", "a/b/c", "a/", "/b", "a b/c", "../x", "a/..", "-a/b"]) {
      expect(isRepositoryName(bad)).toBe(false);
      const error = await fails(repositoryName({ flag: Option.some(bad), origin: Option.none() }));
      expect(error.detail).toContain("is not <owner>/<name>");
    }
  });
});

describe("stepsFromManifest [FD-IFC-123]", () => {
  it("answers the steps of the check entry that lists dispatch", async () => {
    const steps = await run(
      stepsFromManifest(
        JSON.stringify({
          version: 1,
          runs: [
            {
              recipe: "check",
              label: "nightly",
              triggers: ["cron"],
              params: { steps: [{ label: "n", command: "x" }] },
            },
            check,
          ],
        }),
      ),
    );
    expect(steps).toEqual([{ label: "test", command: "make test", timeoutSec: 60 }]);
  });
  it("stops without a manifest and prints a whole manifest to create", async () => {
    const error = await fails(stepsFromManifest(null));
    expect(error.detail).toContain("has no .github/flare-dispatch.json");
    expect(error.detail).toContain('"recipe": "check"');
    expect(error.detail).toContain('"version": 1');
  });
  it("stops on text that is not JSON", async () => {
    expect((await fails(stepsFromManifest("{"))).detail).toContain("is not JSON");
  });
  it("stops on a manifest the control plane's schema rejects", async () => {
    const error = await fails(stepsFromManifest(JSON.stringify({ version: 2, runs: [] })));
    expect(error.detail).toContain("does not decode");
    expect(error.detail).toContain('"recipe": "check"');
  });
  it("stops without a check entry and prints the entry to add", async () => {
    const error = await fails(
      stepsFromManifest(manifest({ recipe: "oxlint", triggers: ["pull_request"] })),
    );
    expect(error.detail).toContain("has no `check` entry");
    expect(error.detail).toContain('"triggers": ["dispatch"]');
  });
  it("stops when no check entry lists the dispatch trigger", async () => {
    const error = await fails(
      stepsFromManifest(manifest({ ...check, triggers: ["pull_request"] })),
    );
    expect(error.detail).toContain("does not list the `dispatch` trigger");
    expect(error.detail).toContain('"triggers": ["dispatch"]');
  });
  it("stops on params without steps, and on an empty step list", async () => {
    for (const params of [undefined, {}, { steps: [] }, { steps: [{ label: "x" }] }]) {
      const error = await fails(
        stepsFromManifest(manifest({ recipe: "check", triggers: ["dispatch"], params })),
      );
      expect(error.detail).toContain("params.steps does not decode");
    }
  });
});

describe("captureRepository [FD-PROF-069]", () => {
  it("marks the capture a local, non-confidential work tree and carries the manifest at the commit", () => {
    const capture = captureRepository("acme/private-widget", "a".repeat(40), '{"version":1}');
    expect(capture.confidentiality).toBe("non-confidential");
    expect(capture.local).toBe(true);
    expect(capture.repository).toBe("acme/private-widget");
    expect(capture.head).toBe("a".repeat(40));
    expect(
      Buffer.from(capture.files[".github/flare-dispatch.json"] ?? "", "base64").toString(),
    ).toBe('{"version":1}');
  });
});
