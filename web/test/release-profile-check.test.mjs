import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateReleaseProfileSource } from "../scripts/release-profile-check.mjs";

const execFileAsync = promisify(execFile);
const profileUrl = new URL("../src/lib/profile.ts", import.meta.url);
const checkerUrl = new URL("../scripts/release-profile-check.mjs", import.meta.url);

function fixture({ defaultProfile = "injective-testnet", directories = [], previews = [] } = {}) {
  return `
    const NETWORK_PROFILES = {
      "injective-testnet": {
        id: "injective-testnet",
        suiteDirectories: ${JSON.stringify(directories)},
        previewSuiteDirectories: ${JSON.stringify(previews)},
      },
    };
    const DEFAULT_PROFILE = ${JSON.stringify(defaultProfile)};
  `;
}

test("checked-in Web SuiteDirectory profile passes the AST gate and CLI", async () => {
  const source = await readFile(profileUrl, "utf8");
  assert.deepEqual(validateReleaseProfileSource(source, fileURLToPath(profileUrl)), {
    defaultProfile: "injective-testnet",
    profileIds: ["injective-testnet"],
  });
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    fileURLToPath(checkerUrl),
    fileURLToPath(profileUrl),
  ]);
  assert.equal(stderr, "");
  assert.match(stdout, /^WEB RELEASE PROFILE: PASS \(default=injective-testnet, profiles=1\)\r?\n$/);
});

test("release profile gate rejects a missing default", () => {
  assert.throws(
    () => validateReleaseProfileSource(fixture({ defaultProfile: "missing" })),
    /DEFAULT_PROFILE "missing" is not a key/,
  );
});

test("release profile gate rejects a Directory before evidence approval", () => {
  assert.throws(
    () => validateReleaseProfileSource(fixture({ directories: [{ name: "Suite", address: "0x1111111111111111111111111111111111111111" }] })),
    /must contain only named, unique, approved deployment addresses/,
  );
});

test("release profile gate keeps the CypherOS Directory in the preview list", () => {
  const address = "0x227B8A511660244a63a896026644397C081eD26f";
  const name = "Suite v5 · CypherOS";
  assert.doesNotThrow(() => validateReleaseProfileSource(fixture({ previews: [{ name, address }] })));
  assert.throws(
    () => validateReleaseProfileSource(fixture({ directories: [{ name, address }] })),
    /\.suiteDirectories must contain only/,
  );
  assert.throws(
    () => validateReleaseProfileSource(fixture({ previews: [{ name, address: "0x1111111111111111111111111111111111111111" }] })),
    /\.previewSuiteDirectories must contain only/,
  );
});

test("release profile gate requires a static Directory field", () => {
  const source = `
    const inherited = { suiteDirectories: [] };
    const NETWORK_PROFILES = { "injective-testnet": { ...inherited } };
    const DEFAULT_PROFILE = "injective-testnet";
  `;
  assert.throws(() => validateReleaseProfileSource(source), /may contain only static property assignments/);
});
