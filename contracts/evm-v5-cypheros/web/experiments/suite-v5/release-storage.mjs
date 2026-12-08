import { AwsClient } from 'aws4fetch';
import { describe } from './reader.mjs';

export function releaseStorage(config, role) {
  const { origin, bucket, prefix } = config;
  if (!/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(origin) ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !/^acceptance\/fixed-release-[a-f0-9]{32}\/suite-v5$/.test(prefix)) {
    throw new Error('Invalid fixed Release R2 configuration');
  }
  const accessKeyId = process.env['IGIT_V5_R2_' + role + '_ID'];
  const secretAccessKey = process.env['IGIT_V5_R2_' + role + '_SECRET'];
  if (!accessKeyId || !secretAccessKey) throw new Error('Missing fixed Release R2 ' + role + ' credentials');
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto', retries: 0 });
  const objectURL = (id) => new URL('/' + bucket + '/' + prefix + '/' + id, origin);
  if (role === 'READER') return {
    link: async (id) => {
      const url = objectURL(id);
      url.searchParams.set('X-Amz-Expires', '30');
      return (await client.sign(url, { aws: { signQuery: true } })).url;
    },
  };
  return {
    put: async (id, bytes, commitment) => {
      const options = { redirect: 'error', signal: AbortSignal.timeout(15_000) };
      const url = objectURL(id);
      const stored = await client.fetch(url, { ...options, method: 'PUT', body: bytes,
        headers: { 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' } });
      if (!stored.ok) throw new Error('Fixed Release R2 write failed (HTTP ' + stored.status + ')');
      const response = await client.fetch(url, options);
      if (!response.ok) throw new Error('Fixed Release R2 readback failed (HTTP ' + response.status + ')');
      const readback = await describe(await response.arrayBuffer());
      if (readback.size !== commitment.size || readback.sha256 !== commitment.sha256) {
        throw new Error('Fixed Release R2 readback mismatch');
      }
    },
  };
}
