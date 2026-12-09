import test from "node:test";
import assert from "node:assert/strict";
import { R2OrderStateStore, decryptState, encryptState } from "../server/suite-v5-state.mjs";

const key = Buffer.alloc(32, 7);
const config = {
  origin: "https://c16ace0c8f537ac932c0c0507bd90457.r2.cloudflarestorage.com",
  accountId: "c16ace0c8f537ac932c0c0507bd90457",
  bucket: "haohanyhak60",
  prefix: "acceptance/demo-suitev5-20261209/suite-v5",
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
  encryptionKey: key,
};

function memoryR2() {
  let object;
  let version = 0;
  return {
    async fetch(_url, options) {
      if (options.method === "GET") {
        if (!object) return new Response(null, { status: 404 });
        return new Response(object.bytes, { status: 200, headers: {
          ETag: object.etag,
          "x-amz-meta-write-id": object.writeId,
        } });
      }
      const currentETag = object?.etag;
      if (options.headers["If-None-Match"] === "*" && object) return new Response(null, { status: 412 });
      if (options.headers["If-Match"] && options.headers["If-Match"] !== currentETag) {
        return new Response(null, { status: 412 });
      }
      version += 1;
      object = {
        bytes: Buffer.from(options.body),
        etag: `"version-${version}"`,
        writeId: options.headers["x-amz-meta-write-id"],
      };
      return new Response(null, { status: 200 });
    },
  };
}

test("R2 order state encrypts snapshots and atomically rejects stale writers", async () => {
  const client = memoryR2();
  const first = new R2OrderStateStore({ ...config, client });
  const second = new R2OrderStateStore({ ...config, client });

  const empty = await first.read();
  assert.deepEqual(empty, { etag: null, writeId: null, bytes: null });
  assert.equal(await first.compareAndSwap(Buffer.from("database one"), empty.etag), true);

  const snapshot = await first.read();
  assert.equal(snapshot.bytes.toString(), "database one");
  assert.equal(await second.compareAndSwap(Buffer.from("stale database"), empty.etag), false);
  assert.equal(await first.compareAndSwap(Buffer.from("database two"), snapshot.etag), true);
  assert.equal((await second.read()).bytes.toString(), "database two");
});

test("Suite v5 state encryption detects ciphertext changes", () => {
  const encrypted = encryptState(Buffer.from("private order state"), key, Buffer.alloc(12, 3));
  assert.equal(decryptState(encrypted, key).toString(), "private order state");
  encrypted[encrypted.length - 1] ^= 1;
  assert.throws(() => decryptState(encrypted, key));
});
