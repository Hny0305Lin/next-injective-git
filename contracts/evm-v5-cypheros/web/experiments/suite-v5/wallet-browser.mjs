import { stringToHex } from 'viem';
import { ReleaseIssue } from './release-errors.mjs';

export async function browserSigner(profile) {
  const provider = globalThis.ethereum;
  if (!provider) throw new Error('请连接 EVM 钱包');
  const [address] = await provider.request({ method: 'eth_requestAccounts' });
  return connectedReleaseSigner(profile, provider, address);
}

export async function connectedReleaseSigner(profile, provider, address, check = () => {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address ?? '')) throw new Error('没有连接钱包');
  const verifyAccount = async () => {
    check();
    const [current] = await provider.request({ method: 'eth_accounts' });
    if (current?.toLowerCase() !== address.toLowerCase() ||
        Number(await provider.request({ method: 'eth_chainId' })) !== profile.chainId) {
      throw new ReleaseIssue('WALLET-SESSION-CHANGED', '请切回原订单的钱包和 Injective EVM 测试网（链 1439）。');
    }
    check();
  };
  await verifyAccount();
  return { address, verifyAccount, sendTransaction: (tx) => {
    check();
    return provider.request({ method: 'eth_sendTransaction', params: [tx] });
  }, signMessage: async ({ message }) => {
    await verifyAccount();
    const signature = await provider.request({ method: 'personal_sign', params: [stringToHex(message), address] });
    await verifyAccount();
    return signature;
  } };
}

export function downloadJSON(value, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function fetchJSON(path) {
  const response = await fetch(path, { cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error('无法加载实验配置');
  return response.json();
}

export async function loadIdentity(file) {
  if (!file || file.size > 8192) throw new Error('请选择读取密钥文件');
  const key = JSON.parse(await file.text());
  if (typeof key.publicKey !== 'string' || typeof key.privateKey !== 'string') throw new Error('无效读取密钥文件');
  return key;
}
