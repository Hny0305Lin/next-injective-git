import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { deriveSuiteV5ObjectProxyKey } from "../server/suite-v5-state.mjs";
import { proofFiles } from "../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-proof-artifacts.mjs";
import serviceHandler from "./index.mjs";

let objectStorage;
let objectKey;
let objectOrigin;
let objectBucket;
let objectPrefix;
const proofArtifacts = new Map(Object.values(proofFiles).flat().map(([name, size, sha256]) => [name, { size, sha256 }]));

function loadObjectRuntime() {
  if (objectStorage && objectKey) return { objectStorage, objectKey };
  const configValue = process.env.IGIT_V5_SERVER_CONFIG_JSON;
  const stateKeyValue = process.env.IGIT_V5_STATE_ENCRYPTION_KEY;
  if (!configValue || !stateKeyValue) throw new Error("Suite v5 object storage is unavailable");
  const config = JSON.parse(configValue);
  if (config.profile?.origin !== "https://www.igit.xyz" || config.profile?.webOrigin !== config.profile.origin ||
      config.profile?.apiBase !== "/api/suite-v5" || !config.storage) {
    throw new Error("Suite v5 object storage configuration is invalid");
  }
  const keyBytes = Buffer.from(stateKeyValue, "base64");
  try {
    objectKey = deriveSuiteV5ObjectProxyKey(keyBytes);
  } finally {
    keyBytes.fill(0);
  }
  const { accountId, bucket, prefix } = config.storage;
  const accessKeyId = process.env.IGIT_V5_R2_AUTHOR_ID || process.env.IGIT_V5_R2_READER_ID;
  const secretAccessKey = process.env.IGIT_V5_R2_AUTHOR_SECRET || process.env.IGIT_V5_R2_READER_SECRET;
  if (!/^[a-f0-9]{32}$/.test(accountId ?? "") ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "") ||
      !/^acceptance\/fixed-release-[a-f0-9]{32}\/suite-v5$/.test(prefix ?? "") ||
      !accessKeyId || !secretAccessKey) throw new Error("Suite v5 object storage configuration is invalid");
  objectOrigin = config.profile.objectOrigin;
  objectBucket = bucket;
  objectPrefix = prefix;
  objectStorage = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto", retries: 0 });
  return { objectStorage, objectKey, objectOrigin, objectBucket, objectPrefix };
}

function requestPath(request, origin) {
  const incoming = new URL(request.url, origin);
  const rewrittenPath = incoming.searchParams.get("path");
  if (!rewrittenPath) return incoming.pathname.replace(/^\/api\/suite-v5(?=\/|$)/, "");
  return rewrittenPath;
}

function deny(response) {
  response.statusCode = 403;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.end(JSON.stringify({ error: "Invalid or expired object link" }));
}

async function proxyObject(request, response, object, query) {
  const configuredOrigin = "https://www.igit.xyz";
  const requestOrigin = request.headers.origin;
  if (request.headers.host !== new URL(configuredOrigin).host ||
      (requestOrigin && requestOrigin !== configuredOrigin)) return deny(response);
  const expires = Number(query.get("expires"));
  const token = query.get("token") ?? "";
  const { objectStorage: storage, objectKey: key, objectOrigin: origin, objectBucket: bucket, objectPrefix: prefix } = loadObjectRuntime();
  if (!/^[0-9a-f]{32}$/.test(object) || !Number.isSafeInteger(expires) || expires <= Date.now() ||
      !/^[0-9a-f]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token, "hex"),
        createHmac("sha256", key).update(object + "/" + expires).digest())) {
    return deny(response);
  }
  const objectURL = new URL(`/${bucket}/${prefix}/${object}`, origin);
  const upstream = await storage.fetch(objectURL, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (!upstream.ok || !upstream.body) {
    response.statusCode = 502;
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Release object storage is unavailable" }));
    return;
  }
  const contentLength = upstream.headers.get("content-length");
  const length = contentLength === null ? null : Number(contentLength);
  if (length !== null && Number.isFinite(length) && length > 32 * 1024 * 1024) {
    await upstream.body.cancel();
    response.statusCode = 413;
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Release object exceeds its size limit" }));
    return;
  }
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/octet-stream");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (requestOrigin) {
    response.setHeader("Access-Control-Allow-Origin", configuredOrigin);
    response.setHeader("Vary", "Origin");
  }
  if (length !== null && Number.isSafeInteger(length) && length >= 0) response.setHeader("Content-Length", String(length));
  await new Promise((resolve, reject) => {
    const body = upstream.body;
    const reader = body.getReader();
    let sent = 0;
    const writeNext = async () => {
      try {
        for (let item = await reader.read(); !item.done; item = await reader.read()) {
          sent += item.value.byteLength;
          if (sent > 32 * 1024 * 1024) {
            response.destroy();
            resolve();
            return;
          }
          if (!response.write(item.value)) await new Promise((resume) => response.once("drain", resume));
        }
        response.end();
        resolve();
      } catch (error) {
        response.destroy(error);
        reject(error);
      } finally {
        await reader.cancel().catch(() => {});
      }
    };
    response.on("close", () => { if (!response.writableEnded) void reader.cancel(); });
    void writeNext();
  });
}

async function proxyProof(request, response, name) {
  const configuredOrigin = "https://www.igit.xyz";
  const requestOrigin = request.headers.origin;
  if (request.headers.host !== new URL(configuredOrigin).host ||
      (requestOrigin && requestOrigin !== configuredOrigin)) return deny(response);
  const artifact = proofArtifacts.get(name);
  if (!artifact) {
    response.statusCode = 404;
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Proof artifact not found" }));
    return;
  }
  const { objectStorage: storage, objectOrigin: origin, objectBucket: bucket, objectPrefix: prefix } = loadObjectRuntime();
  const objectURL = new URL(`/${bucket}/${prefix}/proof/${name}`, origin);
  const upstream = await storage.fetch(objectURL, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (!upstream.ok || !upstream.body) {
    response.statusCode = 502;
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Release proof artifact is unavailable" }));
    return;
  }
  const declaredLength = upstream.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) !== artifact.size) {
    await upstream.body.cancel();
    response.statusCode = 502;
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Release proof artifact failed integrity verification" }));
    return;
  }
  const reader = upstream.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      size += item.value.byteLength;
      if (size > artifact.size) {
        await reader.cancel();
        response.statusCode = 502;
        response.setHeader("Cache-Control", "no-store");
        response.end(JSON.stringify({ error: "Release proof artifact failed integrity verification" }));
        return;
      }
      chunks.push(Buffer.from(item.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks, size);
  if (bytes.length !== artifact.size || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
    response.statusCode = 502;
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Release proof artifact failed integrity verification" }));
    return;
  }
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/octet-stream");
  response.setHeader("Content-Length", String(bytes.length));
  response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.end(bytes);
}

export default async function handler(request, response) {
  try {
    const configuredOrigin = "https://www.igit.xyz";
    const incoming = new URL(request.url, configuredOrigin);
    const internalPath = requestPath(request, configuredOrigin);
    const proofMatch = /^\/proof\/([a-z0-9_]+\.(?:wasm|zkey))$/.exec(internalPath);
    if (request.method === "GET" && proofMatch) {
      return await proxyProof(request, response, proofMatch[1]);
    }
    const objectMatch = /^\/objects\/([0-9a-f]{32})$/.exec(internalPath);
    if (request.method === "GET" && objectMatch) {
      return await proxyObject(request, response, objectMatch[1], incoming.searchParams);
    }
    return await serviceHandler(request, response);
  } catch {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.end(JSON.stringify({ error: "Suite v5 release service is unavailable." }));
  }
}
