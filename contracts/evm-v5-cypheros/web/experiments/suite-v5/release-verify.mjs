const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
const digest = async (algorithm, bytes) => hex(await crypto.subtle.digest(algorithm, bytes));
const validPath = path => typeof path === 'string' && path.length > 0 && path.length <= 240 &&
  !path.includes('\\') && !/[\u0000-\u001f\u007f]/.test(path) &&
  path.split('/').every(part => part && !['.', '..', '.git'].includes(part));

function invalid() {
  throw Object.assign(new Error('Release archive does not match the signed file list.'),
    { code: 'RELEASE_ARCHIVE_INVALID', stage: 'archive-verification' });
}

function field(bytes) {
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function octal(bytes) {
  const value = field(bytes).trim();
  if (!/^[0-7]+$/.test(value)) invalid();
  const number = parseInt(value, 8);
  if (!Number.isSafeInteger(number)) invalid();
  return number;
}

function paxFields(bytes) {
  const fields = {};
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0) invalid();
    const lengthText = decoder.decode(bytes.subarray(offset, space));
    if (!/^[1-9][0-9]*$/.test(lengthText)) invalid();
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= space - offset + 2 || offset + length > bytes.length ||
        bytes[offset + length - 1] !== 10) invalid();
    const record = decoder.decode(bytes.subarray(space + 1, offset + length - 1));
    const separator = record.indexOf('=');
    const name = record.slice(0, separator);
    if (separator < 1 || !['path', 'mtime', 'atime', 'ctime', 'comment'].includes(name) || name in fields) invalid();
    fields[name] = record.slice(separator + 1);
    offset += length;
  }
  return fields;
}

export async function verifyReleaseArchive(payload, binding, { includeSizes = false, includeOffsets = false } = {}) {
  if (!Array.isArray(binding?.files) || binding.files.length < 1 || binding.files.length > 100 ||
      payload.length < 1024 || payload.length % 512) invalid();
  const expected = new Map();
  for (const file of binding.files) {
    if (!validPath(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !/^[a-f0-9]{40}$/.test(file.gitBlobOid) || expected.has(file.path)) invalid();
    expected.set(file.path, file);
  }
  const entries = new Map();
  let offset = 0;
  let extended;
  let ended = false;
  while (offset + 512 <= payload.length) {
    const header = payload.subarray(offset, offset + 512);
    if (header.every(value => value === 0)) {
      if (extended || payload.length - offset < 1024 || !payload.subarray(offset).every(value => value === 0)) invalid();
      ended = true;
      break;
    }
    const checksum = header.reduce((sum, value, index) => sum + (index >= 148 && index < 156 ? 32 : value), 0);
    if (checksum !== octal(header.subarray(148, 156)) || field(header.subarray(257, 263)) !== 'ustar') invalid();
    const size = octal(header.subarray(124, 136));
    const start = offset + 512;
    const end = start + size;
    if (end > payload.length) invalid();
    const content = payload.subarray(start, end);
    const type = header[156];
    let path = field(header.subarray(0, 100));
    const prefix = field(header.subarray(345, 500));
    if (prefix) path = prefix + '/' + path;
    offset = start + Math.ceil(size / 512) * 512;
    if (type === 103 || type === 120) {
      if (extended) invalid();
      const fields = paxFields(content);
      if (type === 103 && fields.path) invalid();
      if (type === 120) extended = fields;
      continue;
    }
    path = extended?.path ?? path;
    extended = undefined;
    if (field(header.subarray(157, 257))) invalid();
    if (type === 53) {
      const directory = path.replace(/\/$/, '');
      if (size !== 0 || !validPath(directory) || ![...expected.keys()].some(name => name.startsWith(directory + '/'))) invalid();
      continue;
    }
    const file = expected.get(path);
    if (![0, 48].includes(type) || !validPath(path) || !file || entries.has(path)) invalid();
    const blobHeader = encoder.encode(`blob ${size}\0`);
    const blob = new Uint8Array(blobHeader.length + size);
    blob.set(blobHeader);
    blob.set(content, blobHeader.length);
    if (await digest('SHA-256', content) !== file.sha256 || await digest('SHA-1', blob) !== file.gitBlobOid) invalid();
    entries.set(path, { size, offset: start });
  }
  if (!ended || entries.size !== expected.size) invalid();
  return binding.files.map(({ path, sha256, gitBlobOid }) => ({
    path, sha256, gitBlobOid,
    ...(includeSizes ? { size: entries.get(path).size } : {}),
    ...(includeOffsets ? { offset: entries.get(path).offset } : {}),
  }));
}
