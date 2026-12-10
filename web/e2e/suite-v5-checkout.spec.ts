import { expect, test, type Page } from "@playwright/test";
import { encodeAbiParameters, keccak256, stringToHex, toFunctionSelector } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { suiteV5ReleaseMessage } from "../src/lib/suite-v5";
import { encryptionIdentity } from "../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";

const origin = "https://www.igit.xyz";
const directory = "0x227b8a511660244a63a896026644397c081ed26f";
const owner = "0x0000000000000000000000000000000000000001";
const core = "0x0000000000000000000000000000000000000002";
const buyer = "0x0000000000000000000000000000000000000003";
const otherBuyer = "0x0000000000000000000000000000000000000004";
const repo = "fixed-release-fixture";
const repositoryUrl = "/" + owner + "/" + repo + "?suite=5&directory=" + directory;
const commit = "a".repeat(40);
const manifest = { sha256: "b".repeat(64), size: 1024 };
const resource = "c".repeat(32);
const publisher = privateKeyToAccount(generatePrivateKey());
const orderId = "00000000-0000-4000-8000-000000000005";
const originalTransaction = "0x" + "d".repeat(64);
const payment = {
  network: "1439", amount: "100000000000000000", currency: "WINJ", assetDecimals: 18, poolDecimals: 4,
  pool: "0xf20176d743ea59b550219c4221a23820d3508297", asset: "0x0000000088827d2d103ee2d9a6b781773ae03ffb",
};
const profile = {
  version: 5, origin, webOrigin: origin, apiBase: "/api/suite-v5", directory, chainId: 1439,
  publisher: publisher.address.toLowerCase(), objectOrigin: "https://" + "a".repeat(32) + ".r2.cloudflarestorage.com",
  cypherosTestnet: true,
};
const binding = {
  schema: 1, chainId: 1439, directory, repositoryOwner: owner, repositoryName: repo, sourceCommit: commit,
  repositoryId: keccak256(encodeAbiParameters([{ type: "address" }, { type: "string" }], [owner, repo])),
  files: [{ path: "README.md", sha256: "d".repeat(64), gitBlobOid: "e".repeat(40) }],
};
const catalog = {
  kind: "fixed-release", title: "Fixture Release", description: "Browser acceptance fixture",
  filename: "fixture.tar", digest: manifest.sha256, manifest, binding, resource, ...payment,
};

async function mockRepository(page: Page) {
  const signature = await publisher.signMessage({ message: suiteV5ReleaseMessage(profile, resource, manifest, binding) });
  const encode = (types: string[], values: unknown[]) => encodeAbiParameters(types.map(type => ({ type })), values);
  const calls = new Map([
    ["suiteVersion()", encode(["uint64"], [5n])],
    ["state()", encode(["uint8"], [1])],
    ["configuredChainId()", encode(["uint256"], [1439n])],
    ["core()", encode(["address"], [core])],
    ["coreCodeHash()", encode(["bytes32"], [keccak256("0x1234")])],
    ["moduleId()", encode(["bytes32"], [keccak256(stringToHex("igit.module.repository-core"))])],
    ["suiteDirectory()", encode(["address"], [directory])],
    ["repositories(bytes32)", encode(["address", "string", "string", "bool"], [owner, repo, "main", false])],
    ["refs(bytes32,bytes32)", encode(["bytes20", "bytes32", "uint64", "uint64"],
      ["0x" + commit, "0x" + manifest.sha256, 1024n, 1n])],
  ].map(([fn, output]) => [toFunctionSelector(fn), output]));
  await page.route("https://k8s.testnet.json-rpc.injective.network/**", async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-headers": "content-type",
    } });
    const { method, id, params } = route.request().postDataJSON();
    const result = method === "eth_call" ? calls.get(params[0].data.slice(0, 10)) : ({
      eth_chainId: "0x59f", eth_blockNumber: "0x100", eth_getCode: "0x1234", eth_getBalance: "0x0",
    } as Record<string, string>)[method];
    await route.fulfill({ json: { jsonrpc: "2.0", id, result }, headers: { "access-control-allow-origin": "*" } });
  });
  await page.route(origin + "/api/suite-v5/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/profile")) return route.fulfill({ json: profile, headers: { "access-control-allow-origin": "*" } });
    if (path.endsWith("/catalog")) return route.fulfill({ json: { release: { ...catalog, signature } },
      headers: { "access-control-allow-origin": "*" } });
    await route.abort();
  });
}

async function mockRabby(page: Page, chain = "0x59f") {
  await page.addInitScript(({ buyer, chain }) => {
    let account = buyer;
    const events = new Map<string, Set<(value: unknown) => void>>();
    const requests: string[] = [];
    const fixture = {
      requests,
      sign: async () => "0x" + "a".repeat(130),
      setAccount(address: string) {
        account = address;
        events.get("accountsChanged")?.forEach(listener => listener([account]));
      },
    };
    const provider = {
      isRabby: true,
      on(event: string, listener: (value: unknown) => void) {
        if (!events.has(event)) events.set(event, new Set());
        events.get(event)?.add(listener);
      },
      removeListener(event: string, listener: (value: unknown) => void) {
        events.get(event)?.delete(listener);
      },
      async request({ method }: { method: string }) {
        requests.push(method);
        if (method === "eth_accounts") return [account];
        if (method === "eth_chainId") return chain;
        if (method === "personal_sign") return fixture.sign();
        if (method === "wallet_switchEthereumChain") throw Object.assign(new Error("Fixture refused switch"), { code: 4001 });
        throw new Error("Unexpected wallet method " + method);
      },
    };
    Object.assign(window, {
      rabby: provider,
      ethereum: { request: async () => { throw new Error("Checkout used the wrong wallet."); } },
      checkoutFixture: fixture,
    });
    localStorage.setItem("igit-wallet-provider", "rabby");
  }, { buyer, chain });
}

async function openCheckout(page: Page) {
  await page.goto(repositoryUrl);
  await page.getByRole("button", { name: "购买并解锁" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("0.1 WINJ");
  return dialog;
}

async function loadFixtureKey(page: Page, previousKey?: Awaited<ReturnType<typeof encryptionIdentity>>) {
  const key = previousKey ?? await encryptionIdentity();
  if (!previousKey) await page.getByRole("button", { name: "已有订单或读取密钥" }).click();
  await page.getByLabel(previousKey ? "载入设备上的读取密钥" : "载入读取密钥", { exact: true }).setInputFiles({
    name: "fixture-reading-key.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(key)),
  });
  await expect(page.getByRole("status")).toContainText("读取密钥已载入");
  return key;
}

const apiHeaders = {
  "access-control-allow-origin": "*", "access-control-allow-headers": "content-type,x-request-id",
  "access-control-allow-methods": "POST, OPTIONS",
};

test.beforeEach(async ({ page }) => {
  await mockRepository(page);
});
test("reuses Rabby, recovers a submitted order and serializes repeated clicks while finality is pending", async ({ page }) => {
  const requests: string[] = [];
  let publicKey = "";
  let releaseSettle: () => void = () => {};
  const blocked = new Promise<void>((resolve) => { releaseSettle = resolve; });
  await mockRabby(page);
  await page.route(origin + "/api/suite-v5/api/*", async route => {
    const path = route.request().url().split("/").at(-1)!;
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: apiHeaders });
    requests.push(path);
    const input = route.request().postDataJSON();
    expect(JSON.stringify(input)).not.toContain("privateKey");
    if (path === "challenge") return route.fulfill({ headers: apiHeaders, json: { nonce: "a".repeat(64), expires: Date.now() + 60_000 } });
    if (path === "order") return route.fulfill({ headers: apiHeaders, json: {
      id: orderId, buyer, recipient: "a".repeat(64), publicKey, resource, digest: manifest.sha256, ...payment,
      status: "submitted", transaction: originalTransaction,
    } });
    expect(path).toBe("settle-cypheros");
    expect(input.transaction).toBe(originalTransaction);
    await blocked;
    return route.fulfill({ status: 409, headers: apiHeaders, json: { code: "PAYMENT_PENDING" } });
  });
  const dialog = await openCheckout(page);
  await expect(dialog).toContainText("Rabby");
  await expect(dialog.getByRole("button", { name: "连接钱包" })).toHaveCount(0);
  const key = await loadFixtureKey(page);
  publicKey = key.publicKey;
  await dialog.getByRole("button", { name: "继续结账" }).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  try {
    await expect.poll(() => requests).toEqual(["challenge", "order", "settle-cypheros"]);
    await expect(dialog.getByRole("button", { name: "正在处理…" })).toBeDisabled();
    await expect(dialog.getByRole("link", { name: /下载/ })).toHaveCount(0);
  } finally {
    releaseSettle();
  }
  await expect(dialog.getByRole("alert")).toContainText("PAYMENT_PENDING");
  await expect(dialog.getByRole("alert")).toContainText("Request ID");
  await expect(dialog.getByRole("button", { name: "查询原交易" })).toBeEnabled();
  await expect(dialog.getByRole("link", { name: /下载/ })).toHaveCount(0);
  const methods = await page.evaluate(() => (window as any).checkoutFixture.requests as string[]);
  expect(methods.filter(method => method === "personal_sign")).toHaveLength(2);
  expect(methods).not.toContain("eth_requestAccounts");
  expect(methods).not.toContain("eth_sendTransaction");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "购买并解锁" })).toBeFocused();
  await page.reload();
  await page.getByRole("button", { name: "购买并解锁" }).click();
  await loadFixtureKey(page, key);
  await dialog.getByRole("button", { name: "继续结账" }).click();
  await expect(dialog.getByRole("button", { name: "查询原交易" })).toBeEnabled();
  expect(requests).toEqual(["challenge", "order", "settle-cypheros", "challenge", "order", "settle-cypheros"]);
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).not.toContain("eth_sendTransaction");
});

test("wrong chain blocks signing and wallet refusal retains the switch action", async ({ page }) => {
  await mockRabby(page, "0x1");
  const dialog = await openCheckout(page);
  await expect(dialog).toContainText("网络不匹配");
  await dialog.getByRole("button", { name: "切换到链 1439" }).click();
  await expect(dialog.getByRole("alert")).toContainText("WALLET-NETWORK-4001");
  await expect(dialog.getByRole("button", { name: "切换到链 1439" })).toBeEnabled();
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).not.toContain("personal_sign");
});

test("changing account during a signature prevents posting the stale order", async ({ page }) => {
  let posted = 0;
  await mockRabby(page);
  await page.route(origin + "/api/suite-v5/api/*", route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: apiHeaders });
    if (!route.request().url().endsWith("/challenge")) posted++;
    return route.fulfill({ headers: apiHeaders, json: { nonce: "a".repeat(64), expires: Date.now() + 60_000 } });
  });
  const dialog = await openCheckout(page);
  await loadFixtureKey(page);
  await page.evaluate(() => {
    const fixture = (window as any).checkoutFixture;
    fixture.sign = () => new Promise<string>((resolve) => { fixture.resolve = resolve; });
  });
  await dialog.getByRole("button", { name: "继续结账" }).click();
  await expect.poll(() => page.evaluate(() => Boolean((window as any).checkoutFixture.resolve))).toBe(true);
  await page.evaluate((next) => {
    const fixture = (window as any).checkoutFixture;
    fixture.setAccount(next);
    fixture.resolve("0x" + "a".repeat(130));
  }, otherBuyer);
  await expect(dialog.getByRole("alert")).toContainText("WALLET-SESSION-CHANGED");
  expect(posted).toBe(0);
});

test("mobile layout presents WalletConnect QR, cancels on Escape, and reuses an approved session", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/src/lib/walletconnect.ts*", route => route.fulfill({ contentType: "text/javascript", body: [
    'export const WALLETCONNECT_ID = "walletconnect"; export const WALLETCONNECT_LABEL = "WalletConnect";',
    'export const walletConnectConfigured = () => true; export const restoreWalletConnect = async () => null;',
    'export const disconnectWalletConnect = async () => {};',
    'export class WalletConnectPairingCancelledError extends Error {}',
    'let cancel; export const cancelWalletConnectPairing = () => cancel?.();',
    'export function connectWalletConnect(onUri) { return new Promise((resolve, reject) => {',
    '  onUri("wc:fixture-pairing");',
    '  cancel = () => { window.cancelledFixturePairing = true; reject(new WalletConnectPairingCancelledError()); };',
    '  window.approveFixturePairing = () => resolve({ isWalletConnect: true, accounts: [' + JSON.stringify(buyer) + '],',
    '    request: ({ method }) => { if (method === "eth_chainId") return 1439; throw new Error(method); } });',
    '}); }',
  ].join("\n") }));
  const dialog = await openCheckout(page);
  await dialog.getByRole("button", { name: "连接钱包" }).click();
  await dialog.getByRole("button", { name: "Scan with WalletConnect" }).click();
  await expect(dialog.getByText(/supports Injective EVM testnet \(chain 1439\)/)).toBeVisible();
  await expect(dialog.getByRole("img", { name: "WalletConnect pairing QR code" })).toBeVisible();
  const rect = await dialog.boundingBox();
  expect(rect!.x).toBeGreaterThanOrEqual(0);
  expect(rect!.x + rect!.width).toBeLessThanOrEqual(390);
  expect(rect!.y + rect!.height).toBeLessThanOrEqual(844);
  expect(await dialog.evaluate(node => getComputedStyle(node).animationName)).toBe("none");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => (window as any).cancelledFixturePairing)).toBe(true);
  await page.getByRole("button", { name: "购买并解锁" }).click();
  await dialog.getByRole("button", { name: "连接钱包" }).click();
  await dialog.getByRole("button", { name: "Scan with WalletConnect" }).click();
  await expect(dialog.getByRole("img", { name: "WalletConnect pairing QR code" })).toBeVisible();
  await page.evaluate(() => (window as any).approveFixturePairing());
  await expect(dialog.getByText("WalletConnect · " + buyer.slice(0, 8) + "…" + buyer.slice(-4))).toBeVisible();
  await expect(dialog.getByRole("button", { name: "生成并下载读取密钥" })).toBeEnabled();
});
