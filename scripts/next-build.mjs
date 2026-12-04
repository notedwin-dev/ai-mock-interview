#!/usr/bin/env node
/**
 * Production build wrapper that turns warnings into failures.
 *
 * `next build` exits 0 when Turbopack prints warnings (for example "Dynamic
 * filesystem access causes tracing of the whole project"), so a deploy could
 * succeed while emitting warnings. This wrapper streams the build output
 * unchanged, collects it, and fails the run when a warning line is present.
 *
 * Linting is not part of `next build` in Next 16, so `pnpm build` runs
 * `pnpm lint` before invoking this wrapper.
 *
 * Usage:
 *   node scripts/next-build.mjs              # run next build, fail on warnings
 *   node scripts/next-build.mjs --scan FILE  # only scan an existing log file
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const ANSI = /\u001b\[[0-9;]*m/g;

/** Warning lines as printed by Next/Turbopack and by our own tooling. */
const WARNING_PATTERNS = [
  /^\s*warn(?:ing)?\b/i,
  /^\s*⚠/,
  /encountered \d+ warnings?:/i,
];

/** Strip ANSI colour codes so matching is independent of TTY detection. */
export function stripAnsi(line) {
  return line.replace(ANSI, "");
}

/** Return the lines that count as build warnings. */
export function findWarnings(lines) {
  return lines.filter((line) => {
    const plain = stripAnsi(line);
    return WARNING_PATTERNS.some((pattern) => pattern.test(plain));
  });
}

function readText(file) {
  const raw = readFileSync(file);
  if (raw[0] === 0xff && raw[1] === 0xfe) return raw.toString("utf16le");
  if (raw[0] === 0xfe && raw[1] === 0xff) {
    const swapped = Buffer.alloc(raw.length - 2);
    for (let i = 2; i + 1 < raw.length; i += 2) {
      swapped[i - 2] = raw[i + 1];
      swapped[i - 1] = raw[i];
    }
    return swapped.toString("utf16le");
  }
  return raw.toString("utf8");
}

function scanFile(file) {
  const lines = readText(file).split(/\r?\n/);
  const warnings = findWarnings(lines);
  if (warnings.length === 0) {
    console.log(`No warnings in ${file}`);
    return 0;
  }
  console.error(`${warnings.length} warning line(s) in ${file}:`);
  for (const line of warnings) console.error(`  ${stripAnsi(line).trim()}`);
  return 1;
}

function run() {
  const nextBin = path.join("node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [nextBin, "build"], {
    stdio: ["inherit", "pipe", "pipe"],
  });

  const collected = [];

  const forward = (stream, target) => {
    let buffered = "";
    stream.on("data", (chunk) => {
      target.write(chunk);
      buffered += chunk.toString();
      const parts = buffered.split(/\r?\n/);
      buffered = parts.pop() ?? "";
      collected.push(...parts);
    });
    stream.on("end", () => {
      if (buffered) collected.push(buffered);
    });
  };

  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);

  child.on("close", (code) => {
    const warnings = findWarnings(collected);
    if (code !== 0) {
      console.error(`\nnext build failed with exit code ${code ?? "unknown"}.`);
      process.exit(code ?? 1);
    }
    if (warnings.length > 0) {
      console.error(`\nBuild emitted ${warnings.length} warning line(s); treating as failure:`);
      for (const line of warnings) console.error(`  ${stripAnsi(line).trim()}`);
      process.exit(1);
    }
    console.log("\nBuild completed with no warnings.");
    process.exit(0);
  });
}

const scanFlag = process.argv.indexOf("--scan");
if (scanFlag !== -1) {
  const file = process.argv[scanFlag + 1];
  if (!file) {
    console.error("--scan requires a log file path");
    process.exit(2);
  }
  process.exit(scanFile(file));
} else {
  run();
}
