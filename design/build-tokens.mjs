#!/usr/bin/env node
// Generates design/tokens.css from design/tokens.json. No dependencies.
//   node design/build-tokens.mjs           write tokens.css
//   node design/build-tokens.mjs --check   fail if tokens.css is out of date
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const src = JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"));

function resolve(value) {
  return value.replace(/\{([^}]+)\}/g, (_, path) => {
    let node = src.primitive;
    for (const key of path.split(".")) {
      node = node?.[key];
    }
    if (typeof node !== "string") throw new Error(`Unknown primitive reference {${path}}`);
    return node;
  });
}

function block(selector, tokens, indent = "  ") {
  const lines = Object.entries(tokens).map(([name, value]) =>
    name === "color-scheme" ? `${indent}color-scheme: ${value};` : `${indent}--${name}: ${resolve(value)};`,
  );
  return `${selector} {\n${lines.join("\n")}\n${indent.slice(2)}}`;
}

const header = `/* Generated from tokens.json by build-tokens.mjs. Do not edit by hand. */
/* Theme: set data-theme="light" or "dark" on <html>; with neither, the OS setting decides. */`;

const css = [
  header,
  block(":root", { ...src.global, ...src.theme.light }),
  block(':root[data-theme="dark"]', src.theme.dark),
  `@media (prefers-color-scheme: dark) {\n${block(':root:not([data-theme="light"])', src.theme.dark, "    ")}\n}`,
  "",
].join("\n\n");

const out = join(dir, "tokens.css");
if (process.argv.includes("--check")) {
  if (readFileSync(out, "utf8") !== css) {
    console.error("tokens.css is out of date: run node design/build-tokens.mjs");
    process.exit(1);
  }
  console.log("tokens.css is up to date");
} else {
  writeFileSync(out, css);
  console.log("wrote design/tokens.css");
}
