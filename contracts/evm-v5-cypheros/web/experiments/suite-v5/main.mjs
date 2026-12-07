import git from 'isomorphic-git';
import { Buffer } from 'buffer';
import LightningFS from '@isomorphic-git/lightning-fs';
import { formatUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { authorize, openResource } from './reader.mjs';

globalThis.Buffer ??= Buffer;

const form = document.querySelector('form');
const field = (name) => form.elements.namedItem(name);
const result = document.querySelector('#result');
const download = document.querySelector('#download');
const buttons = [...form.querySelectorAll('[type=submit]')];
let objectURL;
const getJSON = async (path) => (await fetch(path, { cache: 'no-store' })).json();

async function readGit(commit, payload) {
  const storage = new LightningFS.MemoryBackend();
  const fs = new LightningFS('igit-v5-' + crypto.randomUUID(), { db: storage });
  const dir = '/repo';
  await fs.promises.mkdir(dir);
  await git.init({ fs, dir });
  const packHash = Buffer.from(await crypto.subtle.digest('SHA-1', payload.subarray(0, -20)));
  if (!packHash.equals(Buffer.from(payload.subarray(-20)))) throw new Error('Git pack checksum mismatch');
  const filepath = '.git/objects/pack/pack-' + packHash.toString('hex') + '.pack';
  await fs.promises.writeFile(dir + '/' + filepath, payload);
  await git.indexPack({ fs, dir, filepath });

  const seen = new Set();
  async function checkTree(oid) {
    if (seen.has(oid)) return;
    seen.add(oid);
    const { tree } = await git.readTree({ fs, dir, oid });
    for (const entry of tree) {
      if (entry.type === 'tree') await checkTree(entry.oid);
      else if (entry.type === 'blob') await git.readBlob({ fs, dir, oid: entry.oid });
    }
  }
  const history = await git.log({ fs, dir, ref: commit });
  for (const entry of history) await checkTree(entry.commit.tree);
  const { blob } = await git.readBlob({ fs, dir, oid: commit, filepath: 'README.md' });
  return new TextDecoder().decode(blob);
}

function showDownload(bytes, filename, type) {
  objectURL = URL.createObjectURL(new Blob([bytes], { type }));
  download.href = objectURL;
  download.download = filename;
  download.hidden = false;
}

const profile = await getJSON('/profile');
const catalog = await getJSON('/catalog');
const walletChoice = field('wallet-choice');
const walletFile = field('wallet');
const updateWalletInput = () => {
  walletFile.disabled = profile.demoWallets && walletChoice.value !== 'file';
  document.querySelector('#wallet-file').hidden = walletFile.disabled;
};
if (profile.demoWallets) {
  document.querySelector('#demo-wallets').hidden = false;
  walletChoice.addEventListener('change', updateWalletInput);
  updateWalletInput();
}
const repository = document.querySelector('#repository');
const repoButton = document.querySelector('#repo-resource');
repository.hidden = repoButton.hidden = !catalog.mode1;
if (catalog.mode1) {
  repository.textContent = catalog.mode1.repo;
  repoButton.addEventListener('click', () => { field('resource').value = catalog.mode1.resource; });
}
document.querySelector('#public-snapshot').hidden = !catalog.publicSnapshot;
document.querySelector('#release').textContent = catalog.release.title + ' · ' + catalog.release.description;
field('resource').value = catalog.mode1?.resource ?? catalog.release.resource;
document.querySelector('#release-resource').addEventListener('click', () => {
  field('resource').value = catalog.release.resource;
});
if (profile.cypherosTestnet) {
  form.querySelector('[value=order]').textContent = '创建测试网付款订单';
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  result.textContent = '';
  if (objectURL) URL.revokeObjectURL(objectURL);
  download.removeAttribute('href');
  download.hidden = true;
  for (const button of buttons) button.disabled = true;
  try {
    const resource = field('resource').value.trim();
    let walletFixture;
    if (walletFile.disabled) {
      const response = await fetch('/demo-wallets/' + walletChoice.value, {
        headers: { 'X-IGIT-Demo': '1' }, cache: 'no-store', mode: 'same-origin', redirect: 'error',
      });
      if (!response.ok) throw new Error('无法载入本地测试钱包');
      walletFixture = await response.json();
    } else {
      walletFixture = JSON.parse(await walletFile.files[0].text());
    }
    const { identity, profile: fixture } = walletFixture;
    if (fixture.version !== 5 || fixture.directory !== profile.directory || fixture.chainId !== profile.chainId ||
        fixture.publisher !== profile.publisher || fixture.origin !== location.origin || profile.origin !== location.origin) {
      throw new Error('Test wallet belongs to a different Suite profile');
    }
    const wallet = privateKeyToAccount(identity.walletKey);
    if (event.submitter.value === 'order') {
      const order = await authorize(profile, wallet, identity, resource, 'order');
      result.textContent = profile.cypherosTestnet
        ? ['订单 ' + order.id, '金额 ' + formatUnits(BigInt(order.amount), 18) + ' WINJ',
          'CypherOS 私密收款地址 ' + order.recipient, '付款确认后使用当前钱包读取。'].join('\n')
        : '已创建模拟付款订单';
      showDownload(JSON.stringify(order, null, 2), 'order.json', 'application/json');
    } else {
      const { manifest, payload } = await openResource(profile, wallet, identity, resource);
      if (manifest.kind === 'git-pack') result.textContent = await readGit(manifest.commit, payload);
      else {
        result.textContent = '源码快照已验证';
        showDownload(payload, 'source.tar', 'application/x-tar');
      }
    }
  } catch (error) {
    result.textContent = error.message;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
});
for (const button of buttons) button.disabled = false;
