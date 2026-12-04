import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { checkoutLayer, prefetchIssues } from "./recipes/executor-layers.ts";
import { cloudIssueWorkspacesLayer, prefetchIssue } from "./recipes/cloud-issue-pr.ts";
import { IssueWorkspaces } from "./recipes/issue-pr.ts";
import { Checkout } from "./recipes/services.ts";
import { workspaceFiles } from "./workspace-files.ts";

const dirs: string[] = [];
const temporary = async () => {
  const dir = await mkdtemp(join(tmpdir(), "fd-files-test-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("trusted workspace files", () => {
  it("creates a missing staging root hierarchy and refuses creation through an existing symlink ancestor", async () => {
    const root = await temporary();
    const files = workspaceFiles(join(root, "missing", "execution"));
    await files.directory("staging/blobs");
    await files.write("staging/blobs/content", "staged");
    expect((await files.read("staging/blobs/content")).toString("utf8")).toBe("staged");
    const outside = await temporary();
    await symlink(outside, join(root, "alias"));
    await expect(
      workspaceFiles(join(root, "alias", "missing", "execution")).directory("staging/blobs"),
    ).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });

  it.each(["target", "parent", "root", "hardlink"] as const)(
    "rejects a hostile %s on reads and writes without exposing or changing external state",
    async (attack) => {
      const root = await temporary();
      const outside = await temporary();
      const privateFile = join(outside, "executor-state");
      await writeFile(privateFile, "executor-private");
      const before = await stat(privateFile);
      let path = "alias";
      let files = workspaceFiles(root);
      if (attack === "target") await symlink(privateFile, join(root, path));
      else if (attack === "parent") {
        await symlink(outside, join(root, path));
        path += "/executor-state";
      } else if (attack === "root") {
        await symlink(outside, join(root, path));
        files = workspaceFiles(join(root, path));
        path = "executor-state";
      } else await link(privateFile, join(root, path));
      await expect(files.read(path)).rejects.toThrow();
      await expect(files.write(path, "corrupted", { parents: true })).rejects.toThrow();
      await expect(files.create(path)).rejects.toThrow();
      expect(await readFile(privateFile, "utf8")).toBe("executor-private");
      expect(await stat(privateFile)).toMatchObject({
        uid: before.uid,
        gid: before.gid,
        mode: before.mode,
        size: before.size,
      });
    },
  );

  it("keeps checkout reads, listings and writes inside the checkout through parent links and traversal", async () => {
    const root = await temporary();
    const outside = await temporary();
    await writeFile(join(outside, "private.txt"), "executor-private");
    await symlink(outside, join(root, "nested"));
    const result = await Effect.runPromise(
      Checkout.use((checkout) =>
        Effect.gen(function* () {
          const read = yield* checkout.read("nested/private.txt");
          const listed = yield* checkout.list("nested");
          const write = yield* Effect.result(checkout.write("nested/private.txt", "corrupted"));
          const escape = yield* checkout.read(`../${outside.split("/").at(-1)}/private.txt`);
          return { read, listed, write, escape };
        }),
      ).pipe(Effect.provide(checkoutLayer(root))),
    );
    expect(result).toMatchObject({
      read: null,
      listed: [],
      escape: null,
      write: { _tag: "Failure" },
    });
    expect(await readFile(join(outside, "private.txt"), "utf8")).toBe("executor-private");
  });

  it("refuses directory and temporary-file creation through a symlink parent", async () => {
    const root = await temporary();
    const outside = await temporary();
    await mkdir(join(root, "safe"));
    await symlink(outside, join(root, "safe", "alias"));
    const files = workspaceFiles(root);
    await expect(files.directory("safe/alias/new")).rejects.toThrow();
    await expect(files.temporary("safe/alias/capture-")).rejects.toThrow();
    expect(await files.list("safe")).toEqual([]);
  });

  it("prefetches neither issue records nor issue lists through a planted file link", async () => {
    const root = await temporary();
    const outside = await temporary();
    const privateFile = join(outside, "executor-state");
    await writeFile(privateFile, "executor-private");
    const file = join(root, "issue.json");
    await symlink(privateFile, file);
    const fetch = async () => new Response("[]");
    const results = await Effect.runPromise(
      Effect.all([
        Effect.result(prefetchIssue("acme/app", 1, file, fetch)),
        Effect.result(prefetchIssues("acme/app", file, fetch)),
      ]),
    );
    for (const result of results) expect(result).toMatchObject({ _tag: "Failure" });
    expect(await readFile(privateFile, "utf8")).toBe("executor-private");
  });

  it.each(["runner-file", "scratch-parent"] as const)(
    "does not overwrite a trusted launcher through a planted %s",
    async (attack) => {
      const root = await temporary();
      const outside = await temporary();
      const launcher = join(outside, "fd-check");
      await writeFile(launcher, "trusted-launcher");
      const scratch = join(root, "scratch");
      if (attack === "scratch-parent") await symlink(outside, scratch);
      else {
        await mkdir(scratch);
        await symlink(launcher, join(scratch, "fd-check"));
      }
      const layer = cloudIssueWorkspacesLayer({
        checkout: root,
        baseCommit: "a".repeat(40),
        stagingDir: join(root, "staging"),
        scratchDir: scratch,
        editLoop: ["true"],
        env: {},
        artifacts: { put: async () => {} },
        process: () => Effect.succeed({ started: true, exitCode: 1, stdout: "", stderr: "" }),
      });
      const opened = await Effect.runPromise(
        IssueWorkspaces.use((workspaces) =>
          Effect.result(
            workspaces.open({
              repository: "acme/app",
              name: "test",
              branch: "issue-test",
              branchPrefix: "issue-",
              base: "main",
              checks: true,
            }),
          ),
        ).pipe(Effect.provide(layer)),
      );
      expect(opened).toMatchObject({ _tag: "Failure", failure: { _tag: "WorkspaceFailed" } });
      expect(await readFile(launcher, "utf8")).toBe("trusted-launcher");
    },
  );
});
