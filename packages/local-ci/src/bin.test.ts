import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

const bin = fileURLToPath(new URL("../bin/fd-ci-local.mjs", import.meta.url));

describe("the fd-ci-local executable [FD-IFC-124]", () => {
  it("is the package's bin", () => {
    expect(pkg.bin["fd-ci-local"]).toBe("bin/fd-ci-local.mjs");
  });
  it("starts from a directory that is not the tool's checkout", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "fd-ci-local-bin-"));
    try {
      const result = spawnSync(bin, ["--help"], { cwd: elsewhere, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--repository");
      expect(result.stdout).toContain("--repo");
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
