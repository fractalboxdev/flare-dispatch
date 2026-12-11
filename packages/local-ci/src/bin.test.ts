import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/fd-ci-local.mjs", import.meta.url));

const help = (executable: string, cwd: string) =>
  spawnSync(executable, ["--help"], { cwd, encoding: "utf8" });

describe("the fd-ci-local executable [FD-IFC-124]", () => {
  it("starts from a directory that is not the tool's checkout, directly and through a link", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "fd-ci-local-bin-"));
    try {
      const link = join(elsewhere, "fd-ci-local");
      symlinkSync(bin, link);
      for (const executable of [bin, link]) {
        const result = help(executable, elsewhere);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("--repository");
      }
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
