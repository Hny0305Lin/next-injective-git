import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { deriveSuiteV5ObjectProxyKey, R2OrderStateStore } from "../server/suite-v5-state.mjs";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_STATE_ATTEMPTS = 8;
let runtime;
let releaseObjectsReady = false;
let releaseObjectsInFlight;

class CapturedResponse {
  constructor() {
    this.headers = new Map();
    this.statusCode = 200;
    this.headersSent = false;
    this.body = Buffer.alloc(0);
  }

  setHeader(name, value) {
    this.headers.set(name.toLowerCase(), value);
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    this.headersSent = true;
    return this;
  }

  end(value = "") {
    this.body = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this.headersSent = true;
  }
}

async function loadRequestBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) throw new Error("Request exceeds the supported size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function requestPath(request, origin) {
  const incoming = new URL(request.url, origin);
  const rewrittenPath = incoming.searchParams.get("path");
  if (!rewrittenPath) return incoming.pathname.replace(/^\/api\/suite-v5(?=\/|$)/, "") + incoming.search;
  incoming.searchParams.delete("path");
  return rewrittenPath + (incoming.search ? incoming.search : "");
}

function requestForService(request, path, bytes) {
  return {
    requestId: request.requestId,
    method: request.method,
    headers: request.headers,
    socket: request.socket,
    url: path,
    async *[Symbol.asyncIterator]() {
      if (bytes.length) yield bytes;
    },
  };
}

function sendCaptured(response, captured) {
  response.statusCode = captured.statusCode;
  for (const [name, value] of captured.headers) response.setHeader(name, value);
  response.end(captured.body);
}

async function uploadFixedReleaseObjects(currentRuntime) {
  if (releaseObjectsReady) return;
  if (releaseObjectsInFlight) return releaseObjectsInFlight;

  releaseObjectsInFlight = (async () => {
    const objectValue = process.env.IGIT_V5_RELEASE_OBJECTS_JSON;
    if (!objectValue) return;

    const { config } = currentRuntime;
    const releaseRecord = config.resources?.[config.offer?.resource];
    if (!releaseRecord || config.catalog?.release?.resource !== config.offer.resource ||
        !config.storage || config.profile.objectOrigin !== config.storage.origin) {
      throw new Error("Suite v5 fixed Release object configuration is invalid");
    }

    const supplied = JSON.parse(objectValue);
    if (!Array.isArray(supplied) || supplied.length !== 2 ||
        supplied.some((object) => !object || !/^[0-9a-f]{32}$/.test(object.id ?? "") ||
          !Number.isSafeInteger(object.size) || object.size < 1 || object.size > 32 * 1024 * 1024 ||
          !/^[0-9a-f]{64}$/.test(object.sha256 ?? "") || typeof object.data !== "string") ||
        new Set(supplied.map((object) => object.id)).size !== supplied.length) {
      throw new Error("Suite v5 fixed Release object payload is invalid");
    }

    const objects = new Map(supplied.map(({ id, size, sha256, data }) => {
      const bytes = Buffer.from(data, "base64");
      if (bytes.length !== size || bytes.toString("base64") !== data ||
          createHash("sha256").update(bytes).digest("hex") !== sha256) {
        throw new Error("Suite v5 fixed Release object failed local integrity verification");
      }
      return [id, { bytes, size, sha256 }];
    }));
    const manifest = objects.get(releaseRecord.manifest?.id);
    const payload = objects.get(releaseRecord.object);
    if (!manifest || !payload || manifest.sha256 !== releaseRecord.manifest.sha256 ||
        manifest.size !== releaseRecord.manifest.size || manifest.sha256 !== config.offer.digest) {
      throw new Error("Suite v5 fixed Release objects do not match the published commitments");
    }

    const { contextFor, releaseStorage } = await import("../server/suite-v5-service.mjs");
    const keyBytes = Buffer.from(config.seller.contentKey, "base64url");
    try {
      const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
      const plain = await crypto.subtle.decrypt({
        name: "AES-GCM",
        iv: manifest.bytes.subarray(0, 12),
        additionalData: contextFor(config.profile, releaseRecord.resource, "manifest"),
      }, key, manifest.bytes.subarray(12));
      const commitment = JSON.parse(Buffer.from(plain)).ciphertext;
      if (payload.size !== commitment?.size || payload.sha256 !== commitment.sha256) {
        throw new Error("Suite v5 fixed Release payload does not match the encrypted manifest");
      }
    } finally {
      keyBytes.fill(0);
    }

    const storage = releaseStorage(config.storage, "WRITER");
    for (const [id, { bytes, size, sha256 }] of objects) {
      await storage.put(id, bytes, { size, sha256 });
    }
  })();

  try {
    await releaseObjectsInFlight;
    releaseObjectsReady = true;
  } finally {
    releaseObjectsInFlight = undefined;
  }
}

function loadRuntime() {
  if (runtime) return runtime;
  const configJSON = process.env.IGIT_V5_SERVER_CONFIG_JSON;
  const sellerJSON = process.env.IGIT_V5_SELLER_JSON;
  const stateKeyValue = process.env.IGIT_V5_STATE_ENCRYPTION_KEY;
  const stateAccessKeyId = process.env.IGIT_V5_R2_AUTHOR_ID || process.env.IGIT_V5_R2_STATE_ID;
  const stateSecretAccessKey = process.env.IGIT_V5_R2_AUTHOR_SECRET || process.env.IGIT_V5_R2_STATE_SECRET;
  if (!configJSON || !sellerJSON || !stateKeyValue || !stateAccessKeyId || !stateSecretAccessKey) {
    throw new Error("Suite v5 server configuration is incomplete");
  }

  const config = JSON.parse(configJSON);
  config.seller = JSON.parse(sellerJSON);
  const stateKey = Buffer.from(stateKeyValue, "base64");
  if (stateKey.length !== 32) throw new Error("Suite v5 state encryption key must be 32 bytes");
  config.objectProxyKey = deriveSuiteV5ObjectProxyKey(stateKey);
  runtime = {
    config,
    origin: config.profile.origin,
    stateStore: new R2OrderStateStore({
      origin: config.profile.objectOrigin,
      accountId: config.storage.accountId,
      bucket: config.storage.bucket,
      prefix: config.storage.prefix,
      accessKeyId: stateAccessKeyId,
      secretAccessKey: stateSecretAccessKey,
      encryptionKey: stateKey,
    }),
  };
  stateKey.fill(0);
  return runtime;
}

async function createService(currentRuntime, databasePath) {
  const { start } = await import("../server/suite-v5-service.mjs");
  return start(dirname(databasePath), currentRuntime.config, {
    web: false,
    listen: false,
    orderPath: databasePath,
  });
}

async function handleAttempt(request, response, currentRuntime, path, bodyBytes) {
  const snapshot = await currentRuntime.stateStore.read();
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "igit-v5-orders-"));
  const databasePath = join(temporaryDirectory, "orders.sqlite");
  let service;

  try {
    if (snapshot.bytes) await writeFile(databasePath, snapshot.bytes, { flag: "wx" });
    service = await createService(currentRuntime, databasePath);
    const captured = new CapturedResponse();
    const serviceRequest = requestForService(request, path, bodyBytes);
    await service.handle(serviceRequest, captured);
    await service.close();
    service = undefined;

    const mustPersist = request.method !== "GET" || path === "/health";
    if (!mustPersist) {
      sendCaptured(response, captured);
      return true;
    }

    const database = await readFile(databasePath);
    if (await currentRuntime.stateStore.compareAndSwap(database, snapshot.etag)) {
      sendCaptured(response, captured);
      return true;
    }
    return false;
  } finally {
    if (service) await service.close();
    const tempRoot = resolve(tmpdir()) + sep;
    const tempPath = resolve(temporaryDirectory);
    if (!tempPath.startsWith(tempRoot)) throw new Error("Refusing to remove Suite v5 data outside the temporary directory");
    await rm(tempPath, { recursive: true, force: true });
  }
}

export default async function handler(request, response) {
  const requestId = response.requestId ?? randomUUID();
  request.requestId = requestId;
  response.setHeader("X-Request-ID", requestId);
  let stage = "configuration";
  try {
    const currentRuntime = loadRuntime();
    stage = "release-objects";
    await uploadFixedReleaseObjects(currentRuntime);
    stage = "order-state";
    const path = requestPath(request, currentRuntime.origin);
    const bodyBytes = request.method === "GET" ? Buffer.alloc(0) : await loadRequestBody(request);

    for (let attempt = 0; attempt < MAX_STATE_ATTEMPTS; attempt += 1) {
      if (await handleAttempt(request, response, currentRuntime, path, bodyBytes)) return;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(25 * (attempt + 1), 200)));
    }
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ code: "ORDER_STATE_BUSY", stage, requestId,
      error: "Suite v5 order state is busy. Retry the same order." }));
  } catch (error) {
    console.error("Suite v5 service failed", {
      stage,
      requestId,
      code: error?.code ?? error?.name ?? "Error",
      status: Number.isInteger(error?.status) ? error.status : undefined,
    });
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ code: "SERVICE_" + stage.toUpperCase().replaceAll("-", "_"), stage, requestId,
      error: "Suite v5 release service is unavailable. Retry the original order." }));
  }
}
