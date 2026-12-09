import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { encodeAbiParameters, getAddress, keccak256 } from 'viem';

const maxArchiveBytes = 32 * 1024 * 1024 - 28;
const addressPattern = /^0x[0-9a-f]{40}$/;
const repositoryIDPattern = /^0x[0-9a-f]{64}$/;
const commitPattern = /^[0-9a-f]{40}$/;

function git(directory, args) {
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function releasePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 240 &&
    !value.startsWith('/') && !value.includes('\\') && !/[\u0000-\u001f\u007f]/.test(value) &&
    value.split('/').every((part) => part && part !== '.' && part !== '..' && part !== '.git');
}

export function createReleaseArchive(directory, repository, commit, paths) {
  const worktree = resolve(directory);
  if (!repository || repository.chainId !== 1439 || !addressPattern.test(repository.directory ?? '') ||
      !repositoryIDPattern.test(repository.repositoryId ?? '') || !addressPattern.test(repository.repositoryOwner ?? '') ||
      typeof repository.repositoryName !== 'string' || !repository.repositoryName || repository.repositoryName.length > 100 ||
      !commitPattern.test(commit) || !Array.isArray(paths) || paths.length < 1 || paths.length > 100 ||
      !paths.every(releasePath) || new Set(paths).size !== paths.length) {
    throw new Error('Invalid Suite v5 repository binding, commit, or file selection');
  }

  const owner = getAddress(repository.repositoryOwner);
  const repositoryId = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'string' }],
    [owner, repository.repositoryName],
  ));
  if (repositoryId !== repository.repositoryId.toLowerCase()) {
    throw new Error('Repository ID does not match the Suite v5 owner and name');
  }

  const resolvedCommit = git(worktree, ['rev-parse', '--verify', `${commit}^{commit}`]).toString('utf8').trim();
  if (resolvedCommit !== commit) throw new Error('The selected Git commit was not resolved exactly');
  const rows = git(worktree, ['ls-tree', '-r', '-z', commit, '--', ...paths])
    .toString('utf8').split('\0').filter(Boolean);
  const entries = rows.map((row) => {
    const separator = row.indexOf('\t');
    if (separator < 0) throw new Error('Invalid Git tree response');
    const [mode, type, gitBlobOid] = row.slice(0, separator).split(' ');
    const path = row.slice(separator + 1);
    if (type !== 'blob' || !['100644', '100755'].includes(mode) || !paths.includes(path) ||
        !/^[0-9a-f]{40}$/.test(gitBlobOid)) {
      throw new Error(`Selected path is not a regular file at the requested commit: ${path}`);
    }
    return { mode, path, gitBlobOid };
  }).sort((left, right) => left.path.localeCompare(right.path, 'en'));
  if (entries.length !== paths.length || new Set(entries.map(({ path }) => path)).size !== paths.length) {
    throw new Error('Every selected path must identify exactly one regular file');
  }

  const files = entries.map(({ path, gitBlobOid }) => ({
    path,
    gitBlobOid,
    sha256: createHash('sha256').update(git(worktree, ['show', `${commit}:${path}`])).digest('hex'),
  }));
  const payload = git(worktree, ['-c', 'core.autocrlf=false', 'archive', '--format=tar', commit,
    '--', ...files.map(({ path }) => path)]);
  if (payload.length < 1 || payload.length > maxArchiveBytes) throw new Error('Selected Release archive exceeds the supported size');

  const binding = {
    schema: 1,
    chainId: 1439,
    directory: repository.directory.toLowerCase(),
    repositoryId,
    repositoryOwner: owner.toLowerCase(),
    repositoryName: repository.repositoryName,
    sourceCommit: commit,
    files,
  };
  return {
    payload,
    binding,
    archiveSha256: createHash('sha256').update(payload).digest('hex'),
  };
}
