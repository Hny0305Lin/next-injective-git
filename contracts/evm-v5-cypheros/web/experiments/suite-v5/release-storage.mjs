import { createHmac } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import { describe } from './reader.mjs';

export function releaseObjectToken(key, id, expires) {
  return createHmac('sha256', key).update(id + '/' + expires).digest();
}

export function releaseStorage(config, role) {
  const { origin, bucket, prefix } = config;
  if (!/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(origin) ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !/^acceptance\/fixed-release-[a-f0-9]{32}\/suite-v5$/.test(prefix)) {
    throw new Error('Invalid fixed Release R2 configuration');
  }
  const accessKeyId = process.env.IGIT_V5_R2_AUTHOR_ID || process.env['IGIT_V5_R2_' + role + '_ID'];
  const secretAccessKey = process.env.IGIT_V5_R2_AUTHOR_SECRET || process.env['IGIT_V5_R2_' + role + '_SECRET'];
  if (!accessKeyId || !secretAccessKey) throw new Error('Missing fixed Release R2 ' + role + ' credentials');
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto', retries: 0 });
  const objectURL = (id) => new URL('/' + bucket + '/' + prefix + '/' + id, origin);
  if (role === 'READER') {
    const open = async (id) => {
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid fixed Release object ID');
      return client.fetch(objectURL(id), {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
    };
    return {
      check: async (id) => {
        const response = await client.fetch(objectURL(id), {
          method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error('Fixed Release ciphertext is unavailable');
      },
      read: async (id) => {
        const response = await open(id);
        if (!response.ok || !response.body) throw new Error('Fixed Release ciphertext is unavailable');
        const declaredSize = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredSize) && declaredSize > 32 * 1024 * 1024) {
          throw new Error('Fixed Release ciphertext exceeds its size limit');
        }
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        try {
          for (let item = await reader.read(); !item.done; item = await reader.read()) {
            size += item.value.byteLength;
            if (size > 32 * 1024 * 1024) throw new Error('Fixed Release ciphertext exceeds its size limit');
            chunks.push(Buffer.from(item.value));
          }
        } finally {
          await reader.cancel();
        }
        return Buffer.concat(chunks, size);
      },
      link: async (id) => {
        const url = objectURL(id);
        url.searchParams.set('X-Amz-Expires', '30');
        return (await client.sign(url, { aws: { signQuery: true } })).url;
      },
      open,
    };
  }
  return {
    put: async (id, bytes, commitment) => {
      const options = { redirect: 'error', signal: AbortSignal.timeout(15_000) };
      const url = objectURL(id);
      const stored = await client.fetch(url, { ...options, method: 'PUT', body: bytes,
        headers: { 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' } });
      if (!stored.ok && stored.status !== 412) throw new Error('Fixed Release R2 write failed (HTTP ' + stored.status + ')');
      const response = await client.fetch(url, options);
      if (!response.ok) throw new Error('Fixed Release R2 readback failed (HTTP ' + response.status + ')');
      const readback = await describe(await response.arrayBuffer());
      if (readback.size !== commitment.size || readback.sha256 !== commitment.sha256) {
        throw new Error('Fixed Release R2 readback mismatch');
      }
    },
  };
}
