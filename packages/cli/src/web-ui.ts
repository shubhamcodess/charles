import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The built web UI's folder (the web package's dist/), or undefined when the package is not installed. */
export function webUiDir(): string | undefined {
  try {
    const pkg = createRequire(import.meta.url).resolve("@kg/web/package.json");
    return join(dirname(pkg), "dist");
  } catch {
    return undefined;
  }
}
