import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

// Evaluate the same plain functions as the userscript, in the test's realm
// so its GM mocks, timers and object comparisons work as usual.
export function load(file, names) {
  const filename = fileURLToPath(new URL(`../src/${file}`, import.meta.url));
  const source = readFileSync(filename, "utf8");
  return compileFunction(
    `"use strict";\n${source}\nreturn { ${names.join(", ")} };`,
    [],
    { filename },
  )();
}
