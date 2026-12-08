import git from 'isomorphic-git';
import { Buffer } from 'buffer';
import LightningFS from '@isomorphic-git/lightning-fs';
import { createPublicClient, createWalletClient, custom, http, keccak256, stringToHex, verifyMessage } from 'viem';
import directoryAbi from '../../../cli/internal/chain/privateabi/SuiteDirectory.json';
import coreAbi from '../../../cli/internal/chain/privateabi/RepositoryCore.json';
import { authorize, encode, encryptionIdentity, hash, openResource, publisherMessage } from './reader.mjs';

globalThis.Buffer ??= Buffer;

const ids = /^0x[0-9a-f]{64}$/;
const addresses = /^0x[0-9a-f]{40}$/;
const hex = /^[0-9a-f]{32}$/;
const branch = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,198}$/;
const moduleID = keccak256(stringToHex('igit.module.repository-core'));
const zeroAddress = '0x' + '0'.repeat(40);
const form = document.querySelector('form');
const field = (name) => form.elements.namedItem(name);
const status = document.querySelector('#status');
const fileList = document.querySelector('#files');
const repository = document.querySelector('#repository');
const content = document.querySelector('#content');

function loopback(location) {
  const url = new URL(location);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.origin === location;
}

function httpsOrigin(value) {
  return typeof value === 'string' && value.startsWith('https://') && new URL(value).origin === value;
}

async function getJSON(url) {
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', credentials: 'omit' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

async function verifyDirectory(profile) {
  const client = createPublicClient({ transport: http(profile.rpc, { fetchOptions: { redirect: 'error' } }) });
  if (await client.getChainId() !== profile.chainId) throw new Error('RPC 网络与实验配置不符');
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const directory = profile.directory;
  const read = (address, abi, functionName, args = []) => client.readContract({ address, abi, functionName, args, blockNumber });
  const dir = (name) => read(directory, directoryAbi, name);
  const directoryCode = await client.getCode({ address: directory, blockNumber });
  if (!directoryCode || directoryCode === '0x') throw new Error('Directory 缺少链上代码');
  const [version, state, chainId, core, digest] = await Promise.all(
    ['suiteVersion', 'state', 'configuredChainId', 'core', 'coreCodeHash'].map(dir));
  if (Number(version) !== 5 || state !== 1 || Number(chainId) !== profile.chainId || core.toLowerCase() === zeroAddress) {
    throw new Error('Directory 版本、状态、网络或模块地址无效');
  }
  const code = await client.getCode({ address: core, blockNumber });
  if (!code || code === '0x' || keccak256(code) !== digest) throw new Error('RepositoryCore 代码哈希不符');
  const coreRead = (name, args) => read(core, coreAbi, name, args);
  const [id, binding] = await Promise.all([coreRead('moduleId'), coreRead('suiteDirectory')]);
  if (id !== moduleID || binding.toLowerCase() !== directory) throw new Error('RepositoryCore 模块绑定不符');
  return coreRead;
}

async function walletFor(profile) {
  if (!globalThis.ethereum) throw new Error('请在浏览器中连接 EVM 钱包');
  const client = createWalletClient({ transport: custom(globalThis.ethereum) });
  if (await client.getChainId() !== profile.chainId) throw new Error('钱包网络与实验配置不符');
  const [address] = await client.requestAddresses();
  if (!address) throw new Error('钱包没有提供账户');
  return {
    address,
    signMessage: async ({ message }) => {
      if (await client.getChainId() !== profile.chainId) throw new Error('钱包网络已切换');
      return client.signMessage({ account: address, message });
    },
  };
}

async function readRepository(core, id) {
  const [owner, name, defaultBranch] = await core('repositories', [id]);
  if (owner.toLowerCase() === zeroAddress || !branch.test(defaultBranch) ||
      defaultBranch.endsWith('/') || defaultBranch.includes('//')) throw new Error('该 Directory 下没有此仓库');
  const ref = 'refs/heads/' + defaultBranch;
  const [tip, digest, size, revision] = await core('refs', [id, keccak256(stringToHex(ref))]);
  if (revision === 0n || size < 29n || size > 33554432n) throw new Error('仓库尚无可读取的版本');
  return { owner, name, ref, commit: tip.slice(2), sha256: digest.slice(2), size: Number(size) };
}

async function verifiedPublication(profile, repoID, current) {
  const entry = await getJSON(new URL('/publication/' + repoID, profile.origin));
  if (!hex.test(entry.resource) || entry.manifest.size !== current.size || entry.manifest.sha256 !== current.sha256 ||
      !(await verifyMessage({ address: current.owner, signature: entry.signature,
        message: publisherMessage(profile, entry.resource, entry.manifest) }))) {
    throw new Error('发布记录与链上版本不符');
  }
  return entry;
}

async function verifyGit(payload, commit) {
  if (payload.length < 32) throw new Error('Git pack 太短');
  const packHash = Buffer.from(await crypto.subtle.digest('SHA-1', payload.subarray(0, -20)));
  if (!packHash.equals(Buffer.from(payload.subarray(-20)))) throw new Error('Git pack 校验失败');
  const fs = new LightningFS('igit-v5-' + crypto.randomUUID(), { db: new LightningFS.MemoryBackend() });
  const dir = '/repo';
  await fs.promises.mkdir(dir);
  await git.init({ fs, dir });
  const filepath = '.git/objects/pack/pack-' + packHash.toString('hex') + '.pack';
  await fs.promises.writeFile(dir + '/' + filepath, payload);
  await git.indexPack({ fs, dir, filepath });
  const options = { fs, dir };
  const checked = new Map();
  async function object(oid, type) {
    if (checked.has(oid)) {
      if (checked.get(oid) !== type) throw new Error('Git 对象类型不符');
      return;
    }
    const entry = await git.readObject({ ...options, oid, format: 'content' });
    const header = Buffer.from(type + ' ' + entry.object.length + '\0');
    const digest = Buffer.from(await crypto.subtle.digest('SHA-1', Buffer.concat([header, entry.object]))).toString('hex');
    if (entry.format !== 'content' || entry.type !== type || digest !== oid) throw new Error('Git 对象校验失败');
    checked.set(oid, type);
  }
  const commits = [commit];
  const trees = [];
  for (let i = 0; i < commits.length; i++) {
    const oid = commits[i];
    if (checked.has(oid)) {
      await object(oid, 'commit');
      continue;
    }
    await object(oid, 'commit');
    const result = await git.readCommit({ ...options, oid });
    commits.push(...result.commit.parent);
    trees.push(result.commit.tree);
  }
  for (let i = 0; i < trees.length; i++) {
    const oid = trees[i];
    if (checked.has(oid)) {
      await object(oid, 'tree');
      continue;
    }
    await object(oid, 'tree');
    const { tree } = await git.readTree({ ...options, oid });
    for (const entry of tree) {
      if (entry.type === 'tree') trees.push(entry.oid);
      else if (entry.type === 'blob') await object(entry.oid, 'blob');
      else if (entry.mode !== '160000') throw new Error('不支持的 Git 树对象');
    }
  }
  return options;
}

function downloadKey(key) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(key)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'igit-v5-reading-key.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function register(profile, wallet) {
  const identity = await encryptionIdentity();
  const raw = new TextEncoder().encode(JSON.stringify({ operation: 'register' }));
  const action = 'register/' + await hash(raw);
  // Save the local part before binding the wallet, so a failed download cannot strand a successful registration.
  downloadKey(identity);
  await authorize(profile, wallet, identity, '0'.repeat(32), action, { route: 'manage', body: encode(raw) });
}

async function init() {
  const pinned = document.querySelector('#suite-v5-profile');
  const profile = pinned ? JSON.parse(pinned.textContent) : await getJSON('/profile');
  const query = new URLSearchParams(location.search);
  const validOrigins = pinned
    ? profile.chainId === 1439 && profile.webOrigin === location.origin && httpsOrigin(profile.webOrigin) &&
      profile.origin !== profile.webOrigin && httpsOrigin(profile.origin) && httpsOrigin(profile.rpc) && httpsOrigin(profile.objectOrigin)
    : !profile.webOrigin && profile.origin === location.origin && loopback(profile.origin) && loopback(profile.rpc);
  if (profile.version !== 5 || !validOrigins || !addresses.test(profile.directory) ||
      !Number.isSafeInteger(profile.chainId) || profile.chainId <= 0 ||
      (profile.objectOrigin && !httpsOrigin(profile.objectOrigin)) ||
      (query.has('directory') && query.get('directory') !== profile.directory)) {
    throw new Error('Suite v5 独立配置无效');
  }
  document.querySelector('#directory').textContent = 'Directory ' + profile.directory;
  field('repository').value = query.get('repository') ?? '';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    fileList.replaceChildren();
    repository.textContent = '';
    content.textContent = '';
    content.hidden = true;
    status.textContent = '正在验证 Directory';
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    try {
      const core = await verifyDirectory(profile);
      if (event.submitter.value === 'register') {
        await register(profile, await walletFor(profile));
        status.textContent = '钱包已登记。请保存读取密钥并把钱包地址交给作者。';
        return;
      }
      const repoID = field('repository').value;
      if (!ids.test(repoID)) throw new Error('仓库 ID 无效');
      if (!field('key').files.length) throw new Error('请选择读取密钥');
      const identity = JSON.parse(await field('key').files[0].text());
      const current = await readRepository(core, repoID);
      const entry = await verifiedPublication(profile, repoID, current);
      const wallet = await walletFor(profile);
      const { manifest, payload } = await openResource(
        { ...profile, publisher: current.owner }, wallet, identity, entry.resource, { publication: entry });
      if (manifest.kind !== 'git-pack' || manifest.repository !== repoID || manifest.ref !== current.ref || manifest.commit !== current.commit) {
        throw new Error('私有清单与链上版本不符');
      }
      const options = await verifyGit(payload, manifest.commit);
      repository.textContent = current.name + ' · ' + current.ref + ' · ' + current.commit;
      const files = await git.listFiles({ ...options, ref: current.commit });
      for (const filepath of files) {
        const button = document.createElement('button');
        button.textContent = filepath;
        button.addEventListener('click', async () => {
          content.hidden = false;
          try {
            const { blob } = await git.readBlob({ ...options, oid: current.commit, filepath });
            content.textContent = new TextDecoder().decode(blob);
          } catch (error) {
            content.textContent = error.message;
          }
        });
        fileList.append(button);
      }
      status.textContent = '已验证并解密仓库';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      for (const button of form.querySelectorAll('button')) button.disabled = false;
    }
  });
}

init().catch((error) => { status.textContent = error.message; });

