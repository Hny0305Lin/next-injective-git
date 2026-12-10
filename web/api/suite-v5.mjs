import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { deriveSuiteV5ObjectProxyKey } from "../server/suite-v5-state.mjs";
import { proofFiles } from "../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-proof-artifacts.mjs";
import serviceHandler from "./index.mjs";

let objectRuntime;
const proofArtifacts = new Map(Object.values(proofFiles).flat().map(([name, size, sha256]) => [name, { size, sha256 }]));

function loadObjectRuntime() {
  if (objectRuntime) return objectRuntime;
  const configValue = process.env.IGIT_V5_SERVER_CONFIG_JSON;
  const stateKeyValue = process.env.IGIT_V5_STATE_ENCRYPTION_KEY;
  if (!configValue || !stateKeyValue) throw new Error("Suite v5 object storage is unavailable");
  const config = JSON.parse(configValue);
  if (config.profile?.origin !== "https://www.igit.xyz" || config.profile?.webOrigin !== config.profile.origin ||
      config.profile?.apiBase !== "/api/suite-v5" || !config.storage) {
    throw new Error("Suite v5 object storage configuration is invalid");
  }
  const keyBytes = Buffer.from(stateKeyValue, "base64");
  let objectKey;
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
  const objectOrigin = config.profile.objectOrigin;
  if (objectOrigin !== `https://${accountId}.r2.cloudflarestorage.com` || config.storage.origin !== objectOrigin) {
    throw new Error("Suite v5 object storage origin is invalid");
  }
  objectRuntime = {
    objectStorage: new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto", retries: 0 }),
    objectKey, objectOrigin, objectBucket: bucket, objectPrefix: prefix,
  };
  return objectRuntime;
}

function failure(response, status, code, error, upstreamStatus) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.end(JSON.stringify({ code, error, stage: "release-object", requestId: response.requestId,
    ...(upstreamStatus ? { upstreamStatus } : {}) }));
}

function upstreamFailure(response, upstream) {
  const codes = { 403: "R2_FORBIDDEN", 404: "RELEASE_OBJECT_MISSING", 409: "R2_CONFLICT" };
  return failure(response, upstream.status === 404 ? 404 : 502, codes[upstream.status] ?? "R2_UNAVAILABLE",
    "Release object read failed. Retry the original order with the request ID.", upstream.status);
}

function requestPath(request, origin) {
  const incoming = new URL(request.url, origin);
  const rewrittenPath = incoming.searchParams.get("path");
  if (!rewrittenPath) return incoming.pathname.replace(/^\/api\/suite-v5(?=\/|$)/, "");
  return rewrittenPath;
}

function requestIdFromHeader(request) {
  const value = request.headers?.['x-request-id'];
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value : randomUUID();
}

function allowRequestOrigin(request, response) {
  const requestOrigin = request.headers.origin;
  if (requestOrigin === 'https://www.igit.xyz') {
    response.setHeader('Access-Control-Allow-Origin', requestOrigin);
    response.setHeader('Access-Control-Expose-Headers', 'X-Request-ID');
    response.setHeader('Vary', 'Origin');
  }
}

function deny(response) {
  return failure(response, 403, "OBJECT_LINK_DENIED", "Invalid origin or expired object link. Sign to read again.");
}

async function proxyObject(request, response, object, query) {
  const configuredOrigin = "https://www.igit.xyz";
  const requestOrigin = request.headers.origin;
  if (request.headers.host !== new URL(configuredOrigin).host ||
      (requestOrigin && requestOrigin !== configuredOrigin)) return deny(response);
  allowRequestOrigin(request, response);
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
    return upstreamFailure(response, upstream);
  }
  if (upstream.headers.get("content-type")?.split(";")[0] !== "application/octet-stream") {
    await upstream.body.cancel();
    return failure(response, 502, "OBJECT_CONTENT_TYPE", "Release object metadata is invalid.");
  }
  const contentLength = upstream.headers.get("content-length");
  const length = contentLength === null ? null : Number(contentLength);
  if (length !== null && Number.isFinite(length) && length > 32 * 1024 * 1024) {
    await upstream.body.cancel();
    response.statusCode = 413;
    return failure(response, 413, "OBJECT_TOO_LARGE", "Release object exceeds its size limit.");
  }
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/octet-stream");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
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
  allowRequestOrigin(request, response);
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
    return upstreamFailure(response, upstream);
  }
  const declaredLength = upstream.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) !== artifact.size) {
    await upstream.body.cancel();
    return failure(response, 502, "PROOF_INTEGRITY_FAILED", "Release proof artifact failed integrity verification.");
  }
  const reader = upstream.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      size += item.value.byteLength;
      if (size > artifact.size) {
        await reader.cancel();
        return failure(response, 502, "PROOF_INTEGRITY_FAILED", "Release proof artifact failed integrity verification.");
      }
      chunks.push(Buffer.from(item.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks, size);
  if (bytes.length !== artifact.size || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
    return failure(response, 502, "PROOF_INTEGRITY_FAILED", "Release proof artifact failed integrity verification.");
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
  response.requestId = requestIdFromHeader(request);
  response.setHeader("X-Request-ID", response.requestId);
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
  } catch (error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const timedOut = ["TimeoutError", "AbortError"].includes(error.name);
    const code = timedOut ? "R2_TIMEOUT" : "OBJECT_RUNTIME_UNAVAILABLE";
    console.error("Suite v5 object request failed", { code, requestId: response.requestId });
    return failure(response, timedOut ? 504 : 503, code, "Release object service is unavailable. Retry the original order.");
  }
}
