import { formatUnits, stringToHex } from 'viem';
import { authorize, encryptionIdentity, openResource } from './reader.mjs';
import { ownerPath, profileContent, profileKind } from './paid-profile.mjs';

const el = (id) => document.getElementById(id);
const status = el('status');
const buttons = [el('generate'), el('order'), el('read')];
const get = async (path) => {
  const response = await fetch(path, { cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error('无法读取主页设置');
  return response.json();
};
let identity;
let downloadUrl;
let generation = 0;

function clearContent() {
  generation++;
  el('profile-content').hidden = true;
  el('display-name').textContent = el('bio').textContent = '';
  for (const id of ['repositories', 'badges']) {
    el(id).querySelector('ul').replaceChildren();
    el(id).hidden = true;
  }
  el('download').hidden = true;
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
}

try {
  const profile = await get('/profile');
  const { ownerProfile: offer } = await get('/catalog');
  if (profile.origin !== location.origin || ownerPath(profile.publisher) !== location.pathname ||
      offer.ownerRoute !== location.pathname || offer.kind !== profileKind) throw new Error('主页地址或发布者不匹配');
  el('owner').textContent = location.pathname.slice(1);
  el('price').textContent = formatUnits(BigInt(offer.amount), 18) + (profile.cypherosTestnet ? ' WINJ · CypherOS 测试网' : ' INJ · 本地模拟');

  const provider = globalThis.ethereum;
  provider?.on?.('accountsChanged', clearContent);
  provider?.on?.('chainChanged', clearContent);
  async function signer() {
    if (!provider) throw new Error('请安装并连接 EVM 钱包');
    const [address] = await provider.request({ method: 'eth_requestAccounts' });
    if (!/^0x[0-9a-fA-F]{40}$/.test(address ?? '')) throw new Error('没有连接钱包');
    const verifyAccount = async () => {
      const [current] = await provider.request({ method: 'eth_accounts' });
      const chain = await provider.request({ method: 'eth_chainId' });
      if (current?.toLowerCase() !== address.toLowerCase() || Number(chain) !== profile.chainId) {
        throw new Error('钱包地址或网络已变化');
      }
    };
    await verifyAccount();
    return { address, verifyAccount, signMessage: async ({ message }) => {
      await verifyAccount();
      const signature = await provider.request({ method: 'personal_sign', params: [stringToHex(message), address] });
      await verifyAccount();
      return signature;
    } };
  }
  function download(value, name, auto = false) {
    downloadUrl = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
    const link = el('download');
    link.href = downloadUrl;
    link.download = name;
    link.textContent = auto ? '再次下载读取密钥' : '下载订单';
    link.hidden = false;
    if (auto) link.click();
  }
  const run = (operation) => async () => {
    clearContent();
    const active = generation;
    buttons.forEach((button) => button.disabled = true);
    el('key-file').disabled = true;
    status.textContent = '';
    try {
      await operation(active);
    } catch (error) {
      if (active === generation) status.textContent = error.message;
    } finally {
      buttons.forEach((button) => button.disabled = false);
      el('key-file').disabled = false;
    }
  };
  el('generate').onclick = run(async (active) => {
    const generated = await encryptionIdentity();
    if (active !== generation) return;
    identity = generated;
    download(identity, 'igit-profile-read-key.json', true);
    status.textContent = '请妥善保存读取密钥。再次访问时需使用原密钥和下单钱包。';
  });
  el('key-file').onchange = run(async () => {
    identity = undefined;
    const file = el('key-file').files[0];
    if (!file || file.size > 8192) throw new Error('请选择读取密钥文件');
    const value = JSON.parse(await file.text());
    if (typeof value.publicKey !== 'string' || typeof value.privateKey !== 'string') throw new Error('无效读取密钥文件');
    identity = value;
    status.textContent = '已载入读取密钥';
  });
  el('order').onclick = run(async (active) => {
    if (!identity) throw new Error('请先生成或选择读取密钥');
    const wallet = await signer();
    if (active !== generation) return;
    const order = await authorize(profile, wallet, identity, offer.resource, 'order');
    if (active !== generation) return;
    if (order.buyer !== wallet.address.toLowerCase() || order.resource !== offer.resource ||
        order.digest !== offer.manifest.sha256 || order.amount !== offer.amount || order.publicKey !== identity.publicKey) {
      throw new Error('订单与当前主页不匹配');
    }
    status.textContent = profile.cypherosTestnet
      ? ['订单 ' + order.id, 'CypherOS 私密收款地址 ' + order.recipient, '请使用 CypherOS 测试网完成付款并等待作者验款。'].join('\n')
      : '本地模拟订单已创建，等待模拟到账。';
    download(order, 'profile-order.json');
  });
  el('read').onclick = run(async (active) => {
    if (!identity) throw new Error('请先选择下单时的读取密钥');
    const wallet = await signer();
    if (active !== generation) return;
    const { manifest, payload } = await openResource(profile, wallet, identity, offer.resource, { publication: offer });
    await wallet.verifyAccount();
    if (active !== generation) return;
    if (manifest.kind !== profileKind) throw new Error('资源不是个人主页');
    const content = profileContent(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)));
    el('display-name').textContent = content.displayName;
    el('bio').textContent = content.bio;
    for (const id of ['repositories', 'badges']) {
      if (!content[id]?.length) continue;
      for (const value of content[id]) {
        const item = document.createElement('li');
        item.textContent = value;
        el(id).querySelector('ul').append(item);
      }
      el(id).hidden = false;
    }
    el('profile-content').hidden = false;
    status.textContent = '主页资料已解锁';
  });
  buttons.forEach((button) => button.disabled = false);
} catch (error) {
  status.textContent = error.message;
}
