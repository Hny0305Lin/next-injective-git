import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { AwsClient } from "aws4fetch";

const MAX_STATE_BYTES = 64 * 1024 * 1024;

export function deriveSuiteV5ObjectProxyKey(encryptionKey) {
  if (!Buffer.isBuffer(encryptionKey)) encryptionKey = Buffer.from(encryptionKey);
  if (encryptionKey.length !== 32) throw new Error("Invalid Suite v5 state encryption key");
  return createHmac("sha256", encryptionKey).update("igit-v5-release-object-proxy").digest();
}

export function encryptState(bytes, key, iv = randomBytes(12)) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (key.length !== 32 || iv.length !== 12) throw new Error("Invalid Suite v5 state encryption key");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptState(bytes, key) {
  const encrypted = Buffer.from(bytes);
  if (key.length !== 32 || encrypted.length < 30 || encrypted[0] !== 1) {
    throw new Error("Invalid encrypted Suite v5 state object");
  }
  const iv = encrypted.subarray(1, 13);
  const tag = encrypted.subarray(13, 29);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted.subarray(29)), decipher.final()]);
}

export class R2OrderStateStore {
  constructor({ origin, accountId, bucket, prefix, accessKeyId, secretAccessKey, encryptionKey, client }) {
    if (!/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(origin) ||
        !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
        !/^[a-z0-9]{32}$/.test(accountId) || !prefix || prefix.startsWith("/") ||
        prefix.includes("..") || !accessKeyId || !secretAccessKey || encryptionKey?.length !== 32) {
      throw new Error("Invalid Suite v5 durable state configuration");
    }
    this.url = new URL(`/${bucket}/${prefix}/service/orders.sqlite.enc`, origin);
    this.encryptionKey = Buffer.from(encryptionKey);
    this.client = client ?? new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto", retries: 0 });
  }

  async read() {
    const response = await this.client.fetch(this.url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return { etag: null, writeId: null, bytes: null };
    if (!response.ok) throw new Error(`Suite v5 durable state read failed (HTTP ${response.status})`);
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_STATE_BYTES) throw new Error("Suite v5 durable state exceeds its size limit");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_STATE_BYTES) throw new Error("Suite v5 durable state exceeds its size limit");
    const etag = response.headers.get("etag");
    if (!etag) throw new Error("Suite v5 durable state is missing its R2 ETag");
    return { etag, writeId: response.headers.get("x-amz-meta-write-id"), bytes: decryptState(bytes, this.encryptionKey) };
  }

  async compareAndSwap(bytes, previousEtag) {
    const writeId = randomUUID();
    const encrypted = encryptState(bytes, this.encryptionKey);
    const headers = {
      "Content-Type": "application/octet-stream",
      "x-amz-meta-write-id": writeId,
      ...(previousEtag ? { "If-Match": previousEtag } : { "If-None-Match": "*" }),
    };
    let response;
    try {
      response = await this.client.fetch(this.url, {
        method: "PUT",
        headers,
        body: encrypted,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      const current = await this.read();
      if (current.writeId === writeId) return true;
      throw error;
    }
    if (response.status === 409 || response.status === 412) return false;
    if (!response.ok) throw new Error(`Suite v5 durable state write failed (HTTP ${response.status})`);
    return true;
  }
}
