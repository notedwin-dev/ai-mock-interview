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
import { StringDecoder } from "node:string_decoder";

const ANSI = /\u001b\[[0-9;]*m/g;

/** Warning lines as printed by Next/Turbopack and by our own tooling. */
const WARNING_PATTERNS = [
  /^\s*warn(?:ing)?\b/i,
  /^\s*⚠/,
  /encountered \d+ warnings?:/i,
];

/**
 * Next advisories that are not about this codebase. They stay visible in the
 * output but must not fail the build, because they depend on the runner
 * (for example whether CI restored `.next/cache`), not on the change.
 *
 * Every entry needs a reason; do not add code warnings here.
 */
const ALLOWED_ADVISORIES = [
  // Emitted by `next build` on a cold cache. CI caches `.next/cache`, but a
  // first run on a new branch can still be cold, and that is not a defect.
  /No build cache found\. Please configure build caching/i,
];

/** Strip ANSI colour codes so matching is independent of TTY detection. */
export function stripAnsi(line) {
  return line.replace(ANSI, "");
}

/** Return the lines that count as build warnings. */
export function findWarnings(lines) {
  return lines.filter((line) => {
    const plain = stripAnsi(line);
    if (ALLOWED_ADVISORIES.some((pattern) => pattern.test(plain))) {
      return false;
    }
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
  const ignored = lines
    .map(stripAnsi)
    .filter((line) => ALLOWED_ADVISORIES.some((pattern) => pattern.test(line)));
  if (ignored.length > 0) {
    console.log(`Ignoring advisory line(s) in ${file}:`);
    for (const line of ignored) console.log(`  ${line.trim()}`);
  }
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
  // Forward any extra flags (for example `--profile`) to `next build`, so the
  // wrapper keeps the CLI contract it replaced. A leading `build` is accepted
  // for symmetry with `next build` but not forwarded twice. `--scan` is handled
  // below and never reaches this function.
  const rawArgs = process.argv.slice(2);
  const forwarded = rawArgs[0] === "build" ? rawArgs.slice(1) : rawArgs;
  const child = spawn(process.execPath, [nextBin, "build", ...forwarded], {
    stdio: ["inherit", "pipe", "pipe"],
  });

  const collected = [];

  const forward = (stream, target) => {
    // Decoding per chunk can split a multi-byte character (for example the
    // warning marker "⚠") across chunks, which would hide the warning.
    const decoder = new StringDecoder("utf8");
    let buffered = "";
    stream.on("data", (chunk) => {
      target.write(chunk);
      buffered += decoder.write(chunk);
      const parts = buffered.split(/\r?\n/);
      buffered = parts.pop() ?? "";
      collected.push(...parts);
    });
    stream.on("end", () => {
      buffered += decoder.end();
      if (buffered) collected.push(buffered);
    });
  };

  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);

  child.on("close", (code) => {
    const ignored = collected
      .map(stripAnsi)
      .filter((line) => ALLOWED_ADVISORIES.some((pattern) => pattern.test(line)));
    if (ignored.length > 0) {
      console.error("\nIgnoring advisory line(s) that do not originate in this codebase:");
      for (const line of ignored) console.error(`  ${line.trim()}`);
    }
    const warnings = findWarnings(collected);
    if (code !== 0) {
      console.error(`\nnext build failed with exit code ${code ?? "unknown"}.`);
      process.exitCode = code ?? 1;
    } else if (warnings.length > 0) {
      console.error(`\nBuild emitted ${warnings.length} warning line(s); treating as failure:`);
      for (const line of warnings) console.error(`  ${stripAnsi(line).trim()}`);
      process.exitCode = 1;
    } else {
      console.log("\nBuild completed with no warnings.");
      process.exitCode = 0;
    }
  });
}

const scanFlag = process.argv.indexOf("--scan");
if (scanFlag !== -1) {
  const file = process.argv[scanFlag + 1];
  if (!file) {
    console.error("--scan requires a log file path");
    process.exitCode = 2;
  } else {
    process.exitCode = scanFile(file);
  }
} else {
  run();
}
