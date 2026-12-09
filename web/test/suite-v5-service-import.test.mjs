import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("Suite v5 service bundle imports in a native ESM process", async () => {
  const moduleURL = new URL("../server/suite-v5-service.mjs", import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module", "-e",
    `await import(` + JSON.stringify(moduleURL) + `); console.log("ready");`,
  ]);
  assert.equal(stdout.trim(), "ready");
});
