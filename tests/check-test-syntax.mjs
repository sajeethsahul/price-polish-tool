/**
 * Syntax gate for the plain-JS test files.
 *
 * Parses each file with esbuild's JavaScript loader — the same parser Node's
 * ESM loader effectively applies — WITHOUT executing anything (no DB, no
 * bundling of app code). Any TypeScript-only syntax left in a .mjs file fails
 * here first, with a precise line number, instead of crashing mid-run.
 *
 * Run:  node tests\check-test-syntax.mjs
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// Every plain-JS file the test run loads directly. TypeScript-only syntax in
// any of these is a hard crash at load time, so all of them are gated.
const TARGETS = [
  "revert-regression.test.mjs",
  "esbuild-vite-glob.mjs",
  "check-test-syntax.mjs",
];

const { transform } = await import("esbuild");

let failed = false;

for (const file of TARGETS) {
  const target = path.join(here, file);
  let source;
  try {
    source = readFileSync(target, "utf8");
  } catch {
    console.log(`SKIP  ${file} (not present)`);
    continue;
  }

  try {
    await transform(source, {
      loader: "js", // plain JavaScript — TypeScript syntax is rejected
      format: "esm",
      target: "node20",
      sourcefile: file,
      logLevel: "silent",
    });
    console.log(`OK    ${file}`);
  } catch (error) {
    failed = true;
    const detail = error.errors?.length
      ? error.errors
          .map((e) => {
            const loc = `line ${e.location?.line ?? "?"} col ${e.location?.column ?? "?"}`;
            const text = e.location?.lineText
              ? `\n    ${e.location.lineText.trim()}`
              : "";
            return `  ${loc}: ${e.text}${text}`;
          })
          .join("\n")
      : `  ${error.message}`;
    console.log(`ERROR ${file}\n${detail}`);
  }
}

if (failed) {
  console.log("SYNTAX GATE FAILED — no test run attempted.");
  process.exit(1);
}

console.log("SYNTAX OK — all test files parse as plain JavaScript.");
process.exit(0);
