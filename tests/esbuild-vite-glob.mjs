/**
 * esbuild plugin: implement the subset of Vite's `import.meta.glob` used by
 * app/utils/i18n.ts, for the test bundles.
 *
 * Vite compiles `import.meta.glob("../locales/*.json", { eager: true })` into a
 * literal map of { "./relative/path.json": module }. esbuild has no such API,
 * so the call survives bundling and throws `(intermediate value).glob is not a
 * function` at runtime.
 *
 * This plugin replaces the call with the equivalent literal object, reading the
 * JSON files from disk at build time. Only the shape i18n.ts consumes is
 * supported — a record keyed by "…/locales/<file>.json" whose values are
 * `{ default: <parsed json> }`, matching Vite's eager-import shape.
 *
 * No production code is involved: this only affects test bundles.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * @param {string} projectRoot absolute path to the repository root
 * @returns {import("esbuild").Plugin}
 */
export function viteImportMetaGlob(projectRoot) {
  return {
    name: "vite-import-meta-glob",
    setup(build) {
      build.onLoad({ filter: /\.(ts|tsx|mts|mjs|js|jsx)$/ }, async (args) => {
        if (!args.path.includes("app")) return null;

        const original = readFileSync(args.path, "utf8");
        if (!original.includes("import.meta.glob")) return null;

        // Replace every import.meta.glob("<pattern>"[, {...}]) occurrence.
        const replaced = original.replace(
          /import\.meta\.glob\(\s*(['"])([^'"]+)\1[^)]*\)/g,
          (_match, _quote, pattern) => {
            const map = buildGlobMap(projectRoot, args.path, pattern);
            return `(${JSON.stringify(map)})`;
          },
        );

        if (replaced === original) return null;

        return {
          contents: replaced,
          loader:
            args.path.endsWith(".ts") || args.path.endsWith(".tsx")
              ? "ts"
              : "js",
        };
      });
    },
  };
}

/** Build the eager-import map for a simple `dir/*.ext` pattern. */
function buildGlobMap(projectRoot, importerPath, pattern) {
  const importerDir = path.dirname(importerPath);
  // Patterns used here are relative to the importing file ("../locales/*.json").
  const resolved = path.resolve(importerDir, pattern);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved); // "*.json" or "*.ts" etc.

  const dotIndex = base.lastIndexOf(".");
  const suffix = dotIndex >= 0 ? base.slice(dotIndex) : "";

  const out = {};
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (suffix && !entry.endsWith(suffix)) continue;

    const abs = path.join(dir, entry);
    const relToImporter = `./${path
      .relative(importerDir, abs)
      .split(path.sep)
      .join("/")}`;

    // The key Vite produces, and the key i18n.ts reverse-engineers from it.
    const key = `/${path.relative(projectRoot, abs).split(path.sep).join("/")}`;

    if (suffix === ".json") {
      out[key] = { default: JSON.parse(readFileSync(abs, "utf8")) };
    } else {
      // Non-JSON glob members are not used by i18n.ts; skip them rather than
      // fabricate a module shape the consumer does not expect.
      continue;
    }

    // i18n.ts also matches on the raw relative path, so provide that spelling.
    out[relToImporter] = out[key];
  }

  return out;
}
