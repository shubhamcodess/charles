// Writes openapi.json from the API's route table, the source the UI's client types are generated from.
// Run with `pnpm --filter @kg/web gen:api`; a test fails when the committed file is out of date.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { currentOpenApi } from "./openapi-source.js";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "openapi.json");
writeFileSync(out, JSON.stringify(currentOpenApi(), null, 2) + "\n");
console.log(`wrote ${out}`);
