import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const wrapper = fileURLToPath(new URL("../scripts/next-build.mjs", import.meta.url));
const advisory = "⚠ No build cache found. Please configure build caching for faster rebuilds.";

function scan(log: string | Buffer) {
  const directory = mkdtempSync(join(tmpdir(), "aimis-build-log-"));
  try {
    const file = join(directory, "build.log");
    writeFileSync(file, log);
    return spawnSync(process.execPath, [wrapper, "--scan", file], {
      encoding: "utf8",
      timeout: 3_000,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("production build warning gate (--scan)", () => {
  it("allows the cold cache advisory and still displays it", () => {
    const result = scan(`${advisory}\nCompiled successfully\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Ignoring advisory");
    expect(result.stdout).toContain(advisory);
    expect(result.stderr).toBe("");
  });

  it.each([
    "Warning: Dynamic filesystem access",
    "⚠ Dynamic filesystem access",
    "Turbopack build encountered 2 warnings:",
  ])("fails on a real warning even alongside the allowed advisory: %s", (warning) => {
    const result = scan(`${advisory}\r\n\x1b[33m${warning}\x1b[0m`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("1 warning line(s)");
    expect(result.stderr).toContain(warning);
    expect(result.stderr).not.toContain("\x1b");
  });

  it.each(["little", "big"])("detects warnings in a UTF-16 %s-endian log", (endian) => {
    const warning = "⚠ Dynamic filesystem access";
    const log = Buffer.from(`\uFEFF${warning}\r\n`, "utf16le");
    if (endian === "big") log.swap16();

    const result = scan(log);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(warning);
  });
});
