#!/usr/bin/env node
import { join } from "node:path";
import { readSecretLine, run } from "./commands.js";
import { checkoutRoot, withEnvFile } from "./local-setup.js";

// The checkout's .env (the same file Docker Compose reads) fills in what the shell leaves unset.
const root = checkoutRoot();
const { env } = withEnvFile(process.env, root ? join(root, ".env") : undefined);

run(process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env,
  readSecret: () => readSecretLine(),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
