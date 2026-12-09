import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { deriveSuiteV5ObjectProxyKey, R2OrderStateStore } from "../server/suite-v5-state.mjs";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_STATE_ATTEMPTS = 8;
let runtime;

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
  if (!rewrittenPath) return incoming.pathname + incoming.search;
  incoming.searchParams.delete("path");
  return rewrittenPath + (incoming.search ? incoming.search : "");
}

function requestForService(request, path, bytes) {
  return {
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

function loadRuntime() {
  if (runtime) return runtime;
  const configJSON = process.env.IGIT_V5_SERVER_CONFIG_JSON;
  const sellerJSON = process.env.IGIT_V5_SELLER_JSON;
  const stateKeyValue = process.env.IGIT_V5_STATE_ENCRYPTION_KEY;
  const stateAccessKeyId = process.env.IGIT_V5_R2_STATE_ID;
  const stateSecretAccessKey = process.env.IGIT_V5_R2_STATE_SECRET;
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
  try {
    const currentRuntime = loadRuntime();
    const path = requestPath(request, currentRuntime.origin);
    const bodyBytes = request.method === "GET" ? Buffer.alloc(0) : await loadRequestBody(request);

    for (let attempt = 0; attempt < MAX_STATE_ATTEMPTS; attempt += 1) {
      if (await handleAttempt(request, response, currentRuntime, path, bodyBytes)) return;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(25 * (attempt + 1), 200)));
    }
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Suite v5 order state is busy. Retry the same order." }));
  } catch {
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Suite v5 release service is unavailable." }));
  }
}
