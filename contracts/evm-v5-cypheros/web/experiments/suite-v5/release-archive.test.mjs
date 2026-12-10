import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, keccak256 } from 'viem';
import { test } from 'node:test';
import { createReleaseArchive } from './release-archive.mjs';
import { verifyReleaseArchive } from './release-verify.mjs';

function git(directory, args) {
  return execFileSync('git', ['-C', directory, ...args], { stdio: 'pipe', windowsHide: true }).toString().trim();
}

function archivedFiles(tar) {
  const result = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const name = text(0, 100);
    const prefix = text(345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(text(124, 12).trim() || '0', 8);
    const type = header[156];
    if (type === 0 || type === 48) result.push({ path, bytes: tar.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return result;
}

test('fixed Release archive contains exactly the selected file from its Git commit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'igit-v5-release-archive-'));
  const worktree = join(root, 'worktree');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(worktree);
  git(worktree, ['init', '--quiet', '--initial-branch=main']);
  git(worktree, ['config', 'user.name', 'Suite v5 test']);
  git(worktree, ['config', 'user.email', 'suite-v5@example.invalid']);
  mkdirSync(join(worktree, 'demo-private-test'));
  const sale = Buffer.from('only this new fixture is for sale\n');
  const privateFile = Buffer.from('this fixture stays in the private Git repository\n');
  writeFileSync(join(worktree, 'demo-private-test/sale.txt'), sale);
  writeFileSync(join(worktree, 'demo-private-test/private.txt'), privateFile);
  git(worktree, ['add', '--', 'demo-private-test/sale.txt', 'demo-private-test/private.txt']);
  git(worktree, ['commit', '--quiet', '-m', 'Add fixed Release test fixtures']);
  const commit = git(worktree, ['rev-parse', 'HEAD']);
  const committedSale = execFileSync('git', ['-C', worktree, 'cat-file', 'blob',
    git(worktree, ['rev-parse', `${commit}:demo-private-test/sale.txt`])], {
    stdio: 'pipe', windowsHide: true,
  });
  const committedPrivate = execFileSync('git', ['-C', worktree, 'cat-file', 'blob',
    git(worktree, ['rev-parse', `${commit}:demo-private-test/private.txt`])], {
    stdio: 'pipe', windowsHide: true,
  });

  const repositoryOwner = '0x1111111111111111111111111111111111111111';
  const repositoryName = 'demo-suitev5';
  const repositoryId = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'string' }],
    [repositoryOwner, repositoryName]));
  const selected = createReleaseArchive(worktree, {
    chainId: 1439,
    directory: '0x227b8a511660244a63a896026644397c081ed26f',
    repositoryId,
    repositoryOwner,
    repositoryName,
  }, commit, ['demo-private-test/sale.txt']);

  const entries = archivedFiles(selected.payload);
  assert.deepEqual(entries.map(({ path }) => path), ['demo-private-test/sale.txt']);
  assert.deepEqual(entries[0].bytes, committedSale);
  assert.equal(selected.binding.sourceCommit, commit);
  assert.deepEqual(selected.binding.files.map(({ path }) => path), ['demo-private-test/sale.txt']);
  assert.equal(selected.binding.files[0].sha256, createHash('sha256').update(committedSale).digest('hex'));
  assert.equal(selected.binding.files[0].sha256, createHash('sha256').update(entries[0].bytes).digest('hex'));
  assert.notEqual(selected.binding.files[0].sha256, createHash('sha256').update(committedPrivate).digest('hex'));
  assert.equal(selected.archiveSha256, createHash('sha256').update(selected.payload).digest('hex'));
  assert.doesNotMatch(selected.payload.toString('latin1'), /private\.txt/);
  assert.deepEqual(await verifyReleaseArchive(selected.payload, selected.binding), selected.binding.files);
  await assert.rejects(verifyReleaseArchive(selected.payload, { ...selected.binding,
    files: [{ ...selected.binding.files[0], path: 'demo-private-test/private.txt' }] }), { code: 'RELEASE_ARCHIVE_INVALID' });
  await assert.rejects(verifyReleaseArchive(selected.payload, { ...selected.binding,
    files: [{ ...selected.binding.files[0], sha256: '0'.repeat(64) }] }), { code: 'RELEASE_ARCHIVE_INVALID' });
  await assert.rejects(verifyReleaseArchive(selected.payload, { ...selected.binding,
    files: [{ ...selected.binding.files[0], gitBlobOid: '0'.repeat(40) }] }), { code: 'RELEASE_ARCHIVE_INVALID' });
  const extra = createReleaseArchive(worktree, { ...selected.binding }, commit,
    ['demo-private-test/sale.txt', 'demo-private-test/private.txt']);
  await assert.rejects(verifyReleaseArchive(extra.payload, selected.binding), { code: 'RELEASE_ARCHIVE_INVALID' });
  const tampered = Buffer.from(selected.payload);
  tampered[512] ^= 1;
  await assert.rejects(verifyReleaseArchive(tampered, selected.binding), { code: 'RELEASE_ARCHIVE_INVALID' });
  writeFileSync(join(worktree, 'demo-private-test/sale.txt'), 'seller updated sale\n');
  git(worktree, ['add', '.']);
  git(worktree, ['commit', '--quiet', '-m', 'Update sale']);
  assert.deepEqual(await verifyReleaseArchive(selected.payload, selected.binding), selected.binding.files);

  assert.throws(() => createReleaseArchive(worktree, {
    chainId: 1439,
    directory: '0x227b8a511660244a63a896026644397c081ed26f',
    repositoryId,
    repositoryOwner,
    repositoryName,
  }, commit, ['demo-private-test/private.txt', 'missing.txt']), /regular file|exactly one regular file/);
});
