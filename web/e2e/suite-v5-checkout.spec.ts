import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { encodeAbiParameters, encodeEventTopics, keccak256, parseAbiItem, stringToHex, toFunctionSelector, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { cypherosAssets } from "../../contracts/evm-v5-cypheros/web/experiments/suite-v5/cypheros.mjs";
import { fixedReleaseMessage, releaseRepositoryBinding } from "../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-publication.mjs";
import { encryptionIdentity } from "../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";

const origin = "https://www.igit.xyz";
const directory = "0x227b8a511660244a63a896026644397c081ed26f";
const owner = "0x4a2bf44cdba86e1c56ed54f2d46e85bd2692dc86";
const injectiveOwner = "inj1fg4lgnxm4phpc4hd2nedgm59h5nf9hyxkplmd0";
const explorer = "https://testnet.blockscout.injective.network";
const core = "0x0000000000000000000000000000000000000002";
const buyer = "0x0000000000000000000000000000000000000003";
const otherBuyer = "0x0000000000000000000000000000000000000004";
const repo = "demo-suitev5";
const repositoryUrl = "/" + owner + "/" + repo + "?suite=5&directory=" + directory;
const commit = "a".repeat(40);
const branchTip = "b".repeat(40);
const previousCommit = "9".repeat(40);
const refUpdates = [
  { name: "refs/heads/main", commit: previousCommit, revision: 1n, block: 0x60 },
  { name: "refs/heads/main", commit: branchTip, revision: 2n, block: 0x61 },
  { name: "refs/heads/release-demo", commit, revision: 1n, block: 0x62 },
  { name: "refs/tags/v1.0", commit, revision: 1n, block: 0x63 },
];
const refUpdated = parseAbiItem(
  "event RefUpdated(bytes32 indexed repository, string refName, (bytes20 commit, bytes32 manifestDigest, uint64 manifestSize, uint64 revision) refState, address indexed updater)",
);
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
const files = [
  { path: "docs/" + "long-segment-".repeat(5) + "README.md", bytes: Buffer.from("The tested release contents\n") },
  { path: "LICENSE", bytes: Buffer.from("Fixture license") },
];
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
function makeTar() {
  const entries = files.map(({ path, bytes }) => {
    const header = Buffer.alloc(512);
    header.write(path);
    header.write(bytes.length.toString(8).padStart(11, "0"), 124);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar", 257);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0"), 148);
    const block = Buffer.alloc(512);
    bytes.copy(block);
    return Buffer.concat([header, block]);
  });
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}
const archive = makeTar();
const baseBinding = {
  schema: 1, chainId: 1439, directory, repositoryOwner: owner, repositoryName: repo, sourceCommit: commit,
  repositoryId: keccak256(encodeAbiParameters([{ type: "address" }, { type: "string" }], [owner, repo])),
  files: files.map(({ path, bytes }) => ({
    path, sha256: sha256(bytes),
    gitBlobOid: createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex"),
  })),
};

function publication(resourceId = resource, tampered = false) {
  const key = randomBytes(32);
  const context = (kind: string) => Buffer.from(JSON.stringify(["igit-v5", 1439, directory, resourceId, kind]));
  function encrypt(bytes: Buffer, kind: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(context(kind));
    return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  }
  const bytes = Buffer.from(archive);
  if (tampered) bytes[512] ^= 1;
  const payload = encrypt(bytes, "payload");
  const describe = (data: Buffer) => ({ sha256: sha256(data), size: data.length });
  const manifestBytes = encrypt(Buffer.from(JSON.stringify({
    schema: 1, suiteVersion: 5, resource: resourceId, kind: "source-tar",
    releaseBinding: baseBinding, plaintext: describe(bytes), ciphertext: describe(payload),
  })), "manifest");
  const manifest = describe(manifestBytes);
  const payloadUrl = profile.objectOrigin + "/payload?fixture=1";
  const manifestUrl = profile.objectOrigin + "/manifest?fixture=1";
  const binding = releaseRepositoryBinding(profile, baseBinding);
  const signature = publisher.signMessage({ message: fixedReleaseMessage(profile, resourceId, manifest.sha256, binding) });
  return {
    manifest, manifestBytes, manifestUrl, payload, payloadUrl, signature,
    catalog: {
      kind: "fixed-release", title: "Fixture Release", description: "Browser acceptance fixture",
      filename: "fixture.tar", digest: manifest.sha256, binding, resource: resourceId, ...payment,
    },
    envelope: (publicKey: string) => publicEncrypt({
      key: createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" }),
      padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256", oaepLabel: context("key"),
    }, key).toString("base64url"),
  };
}

async function mockRepository(page: Page, release: () => ReturnType<typeof publication>) {
  const encode = (types: string[], values: unknown[]) => encodeAbiParameters(types.map(type => ({ type })), values);
  const topics = encodeEventTopics({ abi: [refUpdated], args: { repository: baseBinding.repositoryId, updater: owner } });
  await page.route(explorer + "/api?**", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("address")?.toLowerCase()).toBe(core);
    expect(query.get("topic1")).toBe(baseBinding.repositoryId);
    expect(query.get("topic0")).toBe(topics[0]);
    return route.fulfill({ json: { status: "1", result: refUpdates.map(({ block }) => ({ blockNumber: toHex(block) })) }, headers: apiHeaders });
  });
  await page.route("https://k8s.testnet.json-rpc.injective.network/**", async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: apiHeaders });
    const { method, id, params } = route.request().postDataJSON();
    const { catalog, manifest } = release();
    const manifestDigest = "0x" + catalog.digest;
    const manifestSize = BigInt(manifest.size);
    if (method === "eth_getLogs") {
      const filter = params[0];
      expect(filter.address.toLowerCase()).toBe(core);
      expect(filter.topics).toEqual(topics);
      expect(filter.toBlock).toBe(filter.fromBlock);
      const result = refUpdates.filter(({ block }) => toHex(block) === filter.fromBlock).map(update => ({
        address: core, blockHash: "0x" + "1".repeat(64), blockNumber: toHex(update.block), logIndex: "0x0",
        transactionIndex: "0x0", transactionHash: toHex(update.block, { size: 32 }), removed: false, topics,
        data: encodeAbiParameters(refUpdated.inputs.filter(input => !input.indexed), [
          update.name, { commit: `0x${update.commit}`, manifestDigest: `0x${catalog.digest}`, manifestSize, revision: update.revision },
        ]),
      }));
      return route.fulfill({ json: { jsonrpc: "2.0", id, result }, headers: apiHeaders });
    }
    const calls = new Map([
      ["suiteVersion()", encode(["uint64"], [5n])],
      ["state()", encode(["uint8"], [1])],
      ["configuredChainId()", encode(["uint256"], [1439n])],
      ["core()", encode(["address"], [core])],
      ["coreCodeHash()", encode(["bytes32"], [keccak256("0x1234")])],
      ["moduleId()", encode(["bytes32"], [keccak256(stringToHex("igit.module.repository-core"))])],
      ["suiteDirectory()", encode(["address"], [directory])],
      ["repositories(bytes32)", encode(["address", "string", "string", "bool"], [owner, repo, "main", false])],
    ].map(([fn, output]) => [toFunctionSelector(fn), output]));
    let result = method === "eth_call" ? calls.get(params[0].data.slice(0, 10)) : ({
      eth_chainId: "0x59f", eth_blockNumber: "0x100", eth_getCode: "0x1234", eth_getBalance: "0x0",
    } as Record<string, string>)[method];
    if (method === "eth_call" && params[0].data.startsWith(toFunctionSelector("refs(bytes32,bytes32)"))) {
      const ref = refUpdates.findLast(({ name }) => params[0].data.endsWith(keccak256(stringToHex(name)).slice(2)));
      result = encode(["bytes20", "bytes32", "uint64", "uint64"], [
        ref ? "0x" + ref.commit : "0x" + "0".repeat(40), manifestDigest, manifestSize, ref?.revision ?? 0n,
      ]);
    }
    await route.fulfill({ json: { jsonrpc: "2.0", id, result }, headers: apiHeaders });
  });
  await page.route(origin + "/api/suite-v5/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/profile")) return route.fulfill({ json: profile, headers: apiHeaders });
    const { catalog, signature } = release();
    if (path.endsWith("/catalog")) return route.fulfill({ json: { release: { ...catalog, signature: await signature } }, headers: apiHeaders });
    await route.abort();
  });
  await page.route(profile.objectOrigin + "/**", route => route.fulfill({
    headers: apiHeaders, contentType: "application/octet-stream",
    body: route.request().url() === release().manifestUrl ? release().manifestBytes : release().payload,
  }));
}

const apiHeaders = {
  "access-control-allow-origin": "*", "access-control-allow-headers": "content-type,x-request-id",
  "access-control-allow-methods": "POST, OPTIONS, GET",
};

async function mockRabby(page: Page, initialChain = "0x59f", restore = true) {
  await page.addInitScript(({ buyer, initialChain, restore, originalTransaction }) => {
    let account = buyer;
    let chain = initialChain;
    const events = new Map<string, Set<(value: unknown) => void>>();
    const requests: string[] = [];
    const fixture = {
      requests,
      sign: async () => "0x" + "a".repeat(130),
      send: async () => originalTransaction,
      setAccount(address: string) {
        account = address;
        events.get("accountsChanged")?.forEach(listener => listener([account]));
      },
      setChain(id: string) {
        chain = id;
        events.get("chainChanged")?.forEach(listener => listener(chain));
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
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
        if (method === "eth_chainId") return chain;
        if (method === "personal_sign") return fixture.sign();
        if (method === "eth_sendTransaction") return fixture.send();
        if (method === "wallet_switchEthereumChain") {
          if (chain === "0x59f") return null;
          throw Object.assign(new Error("Fixture refused switch"), { code: 4001 });
        }
        throw new Error("Unexpected wallet method " + method);
      },
    };
    Object.assign(window, {
      rabby: provider,
      ethereum: { request: async () => { throw new Error("Checkout used the wrong wallet."); } },
      checkoutFixture: fixture,
    });
    if (restore) localStorage.setItem("igit-wallet-provider", "rabby");
  }, { buyer, initialChain, restore, originalTransaction });
}

async function mockPaymentModule(page: Page, useFundingWallet = false) {
  await page.route("**/release-payment.mjs*", route => route.fulfill({
    contentType: "text/javascript",
    body: [
      "export const paymentIdentity = async () => ({});",
      "export const scanPool = async () => ({ notes: [{ value: 100000000000000000n }] });",
      "export const relayerStatus = async () => {};",
      "export const preparePayment = async () => ({ outputs: ['42'] });",
      "export const getPaymentBlock = async () => 256;",
      "export const submitPayment = async () => { window.fixturePayments = (window.fixturePayments ?? 0) + 1; return " + JSON.stringify(originalTransaction) + "; };",
      "export const confirmPayment = async () => true;",
      ...(useFundingWallet ? [
        "export const scanPool = async () => ({ notes: [] });",
        "export const prepareDeposit = async () => ({ commitment: '43' });",
        "export const fundingStep = async () => ({ functionName: 'approve' });",
        "export async function sendFunding(wallet, _, check, beforeSend) { check(); await beforeSend(); check(); return wallet.sendTransaction({}); }",
      ] : []),
    ].filter(line => !useFundingWallet || !line.includes("notes: [{")).join("\n"),
  }));
}

async function mockOrders(page: Page, release: () => ReturnType<typeof publication>) {
  const requests: string[] = [];
  const state = { key: "", status: "" as "" | "pending" | "submitted" | "settled", pending: false, failRecovery: false };
  const grant = { grantId: "fixture-grant", receipt: { transaction: originalTransaction, block: "256" } };
  const orderPayment = () => {
    const { network, amount, currency, assetDecimals, poolDecimals, pool, asset } = release().catalog;
    return { network, amount, currency, assetDecimals, poolDecimals, pool, asset };
  };
  const order = () => ({
    id: orderId, status: state.status, buyer, recipient: "a".repeat(64), publicKey: state.key,
    resource: release().catalog.resource, digest: release().catalog.digest, ...orderPayment(),
    ...(state.status === "submitted" && { transaction: originalTransaction }),
    ...(state.status === "settled" && grant),
  });
  await page.route(origin + "/api/suite-v5/api/*", async route => {
    const path = route.request().url().split("/").at(-1)!;
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: apiHeaders });
    requests.push(path);
    const input = route.request().postDataJSON();
    expect(JSON.stringify(input)).not.toContain("privateKey");
    const send = (json: unknown, status = 200) => route.fulfill({ headers: apiHeaders, json, status });
    switch (path) {
      case "challenge": return send({ nonce: "a".repeat(64), expires: Date.now() + 60_000 });
      case "order":
        if (state.key && state.key !== input.publicKey) return send({ code: "READING_KEY_MISMATCH" }, 409);
        state.key = input.publicKey;
        state.status ||= "pending";
        return send(order());
      case "payment-submitted":
        expect(input.transaction).toBe(originalTransaction);
        state.status = "submitted";
        return send(order());
      case "settle-cypheros":
        expect(input.transaction).toBe(originalTransaction);
        if (state.pending) return send({ code: "PAYMENT_PENDING" }, 409);
        state.status = "settled";
        return send(grant);
      case "release-orders":
        return send({ orders: state.status && input.wallet === buyer
          ? [{ ...order(), keyMatches: input.publicKey === state.key }] : [] });
      case "release-recover":
        if (state.failRecovery) return send({ code: "REQUEST_FAILED" }, 409);
        expect(state.status).toBe("settled");
        state.key = input.publicKey;
        return send({ orderId, ...grant });
      case "access": {
        if (state.status !== "settled" || input.publicKey !== state.key) return send({ code: "ACCESS_DENIED" }, 403);
        const { catalog, signature, envelope, manifest, manifestUrl, payloadUrl } = release();
        return send({ manifest: { ...manifest, url: manifestUrl }, signature: await signature,
          binding: catalog.binding, envelope: envelope(input.publicKey), payloadUrl });
      }
      default: throw new Error("Unexpected API route " + path);
    }
  });
  return { requests, state };
}

const dialogFor = (page: Page) => page.getByRole("dialog");
const close = (dialog: Locator) => dialog.getByRole("button", { name: "关闭付款弹窗" });
const purchaseTrigger = (page: Page) => page.getByRole("button", { name: "购买并解锁" });
const readTrigger = (page: Page) => page.locator(".suite-v5-repo-toolbar").getByRole("button", { name: "重新读取", exact: true });
const recovery = (dialog: Locator) => dialog.getByRole("button", { name: "订单详情与恢复" });
const downloadLink = (dialog: Locator) => dialog.getByRole("link", { name: "下载", exact: true });
const redownloadLink = (target: Page | Locator) => target.getByRole("link", { name: "重新下载", exact: true });
const paymentDetails = (page: Page) => page.getByRole("button", { name: "付款详情", exact: true });
const repoTab = (page: Page, name: string) => page.getByRole("navigation", { name: "Repository navigation" })
  .getByRole("link", { name, exact: true });
const saveReadingKey = (dialog: Locator) => dialog.getByRole("button", { name: "在此浏览器保存读取密钥" });
const keySavedStatus = (dialog: Locator) => dialog.getByRole("status").filter({ hasText: "密钥已保存在此浏览器" });

const buttonSize = (button: Locator) => button.evaluate(node => {
  const { width, height } = node.getBoundingClientRect();
  return { width, height };
});

async function openCheckout(page: Page, expectedPrice = "0.1 WINJ") {
  await page.goto(repositoryUrl);
  await expect(page.locator(".suite-v5-access-label")).toHaveText(`Fixed Release · ${expectedPrice}`);
  await purchaseTrigger(page).click();
  const dialog = dialogFor(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { level: 2 })).toHaveText("Injective CypherOS Payment System");
  await expect(dialog.getByText(`Release · ${expectedPrice}`, { exact: true })).toBeVisible();
  return dialog;
}

async function importKey(dialog: Locator, key: object) {
  const details = recovery(dialog);
  if ((await details.getAttribute("aria-expanded")) === "false") await details.click();
  await dialog.getByLabel("导入读取密钥").setInputFiles({
    name: "igit-v5-reading-key.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(key)),
  });
}

async function checkLayout(dialog: Locator) {
  const bounds = await dialog.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const body = node.querySelector<HTMLElement>(".suite-v5-checkout-body")!;
    const bodyRect = body.getBoundingClientRect();
    const contentRect = body.firstElementChild!.getBoundingClientRect();
    return {
      horizontal: rect.left - (innerWidth - rect.right),
      vertical: rect.top - (innerHeight - rect.bottom),
      padding: (contentRect.left - bodyRect.left) - (bodyRect.right - contentRect.right),
      bodyOverflowX: body.scrollWidth - body.clientWidth,
    };
  });
  expect(Math.abs(bounds.horizontal)).toBeLessThanOrEqual(2);
  expect(Math.abs(bounds.vertical)).toBeLessThanOrEqual(2);
  expect(Math.abs(bounds.padding)).toBeLessThanOrEqual(2);
  expect(bounds.bodyOverflowX).toBeLessThanOrEqual(1);
}

async function assertCloseOnly(page: Page, dialog: Locator, touch = false) {
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  if (touch) await page.touchscreen.tap(3, 3);
  else await page.mouse.click(3, 3);
  await expect(dialog).toBeVisible();
}

test("opens the Suite v5 demo with both the short path and the suite-only URL", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);

  for (const path of ["/v5/demo?tab=code", `/${injectiveOwner}/${repo}?suite=5`]) {
    await page.goto(path);
    await expect(page).toHaveURL(new URL(path, page.url()).href);
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toContainText(repo);
    await expect(heading.getByRole("link", { name: injectiveOwner })).toBeVisible();
    await expect(page.getByRole("link", { name: "Directory", exact: true })).toHaveCount(0);
    const badge = page.getByText("Suite v5", { exact: true });
    await expect(badge).toHaveClass("badge suite-version suite-version-v5");
    expect(await badge.evaluate((element) => {
      const v4 = document.createElement("span");
      v4.className = "badge suite-version";
      v4.textContent = "Suite v4";
      element.after(v4);
      const styles = [getComputedStyle(element), getComputedStyle(v4)];
      const equalSize = styles.every(style => style.fontSize === styles[0].fontSize &&
        style.padding === styles[0].padding && style.height === styles[0].height);
      v4.remove();
      return equalSize;
    })).toBe(true);
    await expect(purchaseTrigger(page)).toBeVisible();
    await expect(repoTab(page, "Code")).toHaveAttribute("aria-current", "page");
    for (const name of ["Commits", "Refs", "Release"]) {
      await repoTab(page, name).click();
      const expected = new URL(path, page.url());
      expected.searchParams.set("tab", name.toLowerCase());
      await expect(page).toHaveURL(expected.href);
      await expect(repoTab(page, name)).toHaveAttribute("aria-current", "page");
      await expect(purchaseTrigger(page)).toBeVisible();
      if (name !== "Release") await expect(page.getByRole("heading", { name: "Release locked" })).toBeVisible();
      await expect(page.getByText(commit, { exact: true })).toHaveCount(0);
    }
    await repoTab(page, "Code").click();
    const codeUrl = new URL(path, page.url());
    codeUrl.searchParams.delete("tab");
    await expect(page).toHaveURL(codeUrl.href);
    await expect(page.getByRole("button", { name: "docs", exact: true })).toHaveCount(0);
  }
});

test("rejects an explicit unapproved Suite v5 directory", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);

  await page.goto(`/v5/demo?directory=${core}`);
  await expect(page.getByRole("alert").filter({ hasText: "This Suite v5 Directory is not enabled for Injective Testnet." })).toBeVisible();
});

test("formats a different catalog amount using its currency and asset precision", async ({ page }) => {
  const release = publication();
  Object.assign(release.catalog, cypherosAssets.pUSDC, { amount: "250000" });
  await mockRepository(page, () => release);
  await mockRabby(page);
  await mockPaymentModule(page);
  await mockOrders(page, () => release);

  await page.goto(repositoryUrl);
  await expect(page.locator(".suite-v5-access-label")).toHaveText("Fixed Release · 0.25 pUSDC");
  await page.getByRole("button", { name: "打印小票（样票）", exact: true }).click();
  const sample = page.getByRole("dialog", { name: "打印小票（样票）" });
  await expect(sample.getByText("0.25 pUSDC", { exact: true })).toBeVisible();
  await sample.getByRole("button", { name: "关闭小票预览" }).click();

  const dialog = await openCheckout(page, "0.25 pUSDC");
  await dialog.getByRole("button", { name: "生成读取密钥" }).click();
  const checkout = dialog.getByRole("button", { name: "继续结账 · 0.25 pUSDC" });
  await expect(checkout).toBeVisible();
  await checkout.click();
  await expect(dialog.getByRole("button", { name: "确认支付 0.25 pUSDC" })).toBeVisible();
  await dialog.getByRole("button", { name: "取消本次付款" }).click();
});

test("rejects malformed catalog amounts and unsupported asset precision", async ({ page }) => {
  let release = publication();
  await mockRepository(page, () => release);

  release.catalog.amount = "0.1";
  await page.goto(repositoryUrl);
  await expect(page.locator(".suite-v5-error")).toContainText("The Release price is invalid.");

  release = publication();
  Object.assign(release.catalog, cypherosAssets.pUSDC, { assetDecimals: 18 });
  await page.goto(repositoryUrl);
  await expect(page.locator(".suite-v5-error")).toContainText("Invalid CypherOS testnet asset or precision");
});

test("prints a labeled sample invoice from the locked Suite v5 demo", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await page.goto(repositoryUrl);
  const locked = page.getByRole("heading", { name: "Release locked" });
  await expect(locked).toBeVisible();
  await page.getByRole("button", { name: "打印小票（样票）", exact: true }).click();

  const sample = page.getByRole("dialog", { name: "打印小票（样票）" });
  await expect(sample.getByText("Sample invoice · Sample file list")).toBeVisible();
  await expect(sample.getByText("Sample order", { exact: true })).toBeVisible();
  await expect(sample.getByText("0.1 WINJ", { exact: true })).toBeVisible();
  await expect(sample.getByText("0.10074 INJ", { exact: true })).toBeVisible();
  await expect(sample.locator(".suite-receipt-payment img")).toHaveAttribute("src", "/injective-ninja/injminininja-45.png");
  await sample.getByRole("combobox", { name: "纸张", exact: true }).selectOption("a4");
  const exported = page.waitForEvent("download");
  await sample.getByRole("button", { name: "下载 PDF" }).click();
  const pdf = await exported;
  expect(pdf.suggestedFilename()).toBe("igit-receipt-sample.pdf");
  const content = (await readFile((await pdf.path())!)).toString("latin1");
  expect(content).toContain("/MediaBox [0 0 595.275");
  expect(content.split("/Type /Page\n")).toHaveLength(2);

  const closeSample = sample.getByRole("button", { name: "关闭小票预览" });
  expect(await buttonSize(closeSample)).toEqual({ width: 24, height: 24 });
  await closeSample.click();
  await expect(locked).toBeVisible();
});

test("shows scoped release notes with copyable code and omits the locked file details", async ({ page, context }) => {
  let release = publication();
  release.catalog.title = "Suite v5 demo fixed release";
  release.catalog.description = "A testnet release containing the single selected test file.";
  await mockRepository(page, () => release);
  await page.goto(repositoryUrl);
  await expect(page.getByRole("heading", { name: "Release locked" })).toBeVisible();
  await repoTab(page, "Release").click();
  const card = page.getByRole("region", { name: "Injective CypherOS Payment System" });
  const notes = card.getByRole("region", { name: "Release notes" });

  await expect(card).toBeVisible();
  await expect(card.getByText(release.catalog.title, { exact: true })).toHaveCount(0);
  await expect(notes).toHaveCount(0);
  await expect(card).not.toContainText(/selected files?|SHA-256|Source commit/);
  for (const file of baseBinding.files) {
    await expect(card).not.toContainText(file.path);
    await expect(card).not.toContainText(file.sha256);
  }

  const { title, description } = release.catalog;
  release = publication("744efe4cffad8e777facfcaf24c95e4d");
  Object.assign(release.catalog, { title, description });
  await page.reload();
  await expect(notes.getByRole("heading", { name: "恢复原订单" })).toBeVisible();
  await expect(notes.locator('[data-slot="code-block"] pre code')).toHaveText([
    "Get-FileHash -Algorithm SHA256 -LiteralPath './release.tar'",
    "sha256sum -- ./release.tar",
  ]);
  for (const file of baseBinding.files) {
    await expect(card).not.toContainText(file.path);
    await expect(card).not.toContainText(file.sha256);
  }

  const snippet = 'printf "<release>\\n"';
  release.catalog.description = ["**Highlights**", "", "- Author-written notes", "", "```bash", snippet, "```"].join("\n");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.reload();
  await expect(notes.locator("strong")).toHaveText("Highlights");
  await expect(notes.getByRole("listitem")).toHaveText("Author-written notes");
  const codeBlock = notes.locator('[data-slot="code-block"]');
  await expect(codeBlock.getByText("bash", { exact: true })).toBeVisible();
  await expect(codeBlock.locator("pre code")).toHaveText(snippet);
  await codeBlock.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(codeBlock.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(snippet);
});

test("purchases once, verifies the downloaded tar, and reads through reload and browser tab reopen", async ({ page, context }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page);
  await mockPaymentModule(page);
  const { requests } = await mockOrders(page, () => release);
  const dialog = await openCheckout(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await checkLayout(dialog);
  await assertCloseOnly(page, dialog);
  await dialog.getByRole("button", { name: "生成读取密钥" }).click();
  await saveReadingKey(dialog).click();
  await expect(keySavedStatus(dialog)).toBeVisible();
  await expect(keySavedStatus(dialog)).toBeHidden({ timeout: 6_000 });
  await page.reload();
  await purchaseTrigger(page).click();
  await expect(saveReadingKey(dialog)).toBeDisabled();
  await expect(keySavedStatus(dialog)).toHaveCount(0);
  const savedKeyTooltip = page.getByRole("tooltip");
  await page.mouse.move(0, 0);
  await saveReadingKey(dialog).hover();
  await expect(savedKeyTooltip).toHaveText("密钥已保存在此浏览器");
  await page.mouse.move(0, 0);
  await expect(savedKeyTooltip).toBeHidden();
  await dialog.getByRole("button", { name: "继续结账" }).focus();
  await page.keyboard.press("Tab");
  await expect(saveReadingKey(dialog)).toBeFocused();
  await expect(savedKeyTooltip).toBeVisible();
  await expect(dialog.getByRole("button", { name: "继续结账" })).toBeEnabled();
  expect(requests).toEqual([]);
  await dialog.getByRole("button", { name: "继续结账" }).click();
  const receipt = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "确认支付 0.1 WINJ" }).click();
  const downloaded = await receipt;
  expect(downloaded.suggestedFilename()).toBe("fixture.tar");
  const bytes = await readFile((await downloaded.path())!);
  expect(bytes).toEqual(archive);
  const archiveDetails = dialog.getByRole("table", { name: "归档详情" });
  await expect(archiveDetails.getByRole("row")).toHaveCount(3);
  await expect(archiveDetails.getByRole("row", { name: `归档文件名 ${downloaded.suggestedFilename()}` })).toBeVisible();
  await expect(archiveDetails.getByRole("row", { name: `归档大小 ${bytes.length.toLocaleString()} 字节` })).toBeVisible();
  await expect(archiveDetails.getByRole("row", { name: `SHA-256 ${sha256(bytes)}` })).toBeVisible();
  await expect(dialog.getByText("包内文件 · 2 个")).toBeVisible();
  let offset = 0;
  for (const { path } of files) {
    const size = Number.parseInt(bytes.subarray(offset + 124, offset + 135).toString(), 8);
    const row = dialog.getByRole("row", { name: new RegExp(path) });
    await expect(row).toContainText(size + " 字节");
    await expect(row).toContainText(sha256(bytes.subarray(offset + 512, offset + 512 + size)));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  await expect(dialog.getByText("无扩展名", { exact: true })).toBeVisible();
  await expect(downloadLink(dialog)).toBeVisible();
  await expect(downloadLink(dialog)).toHaveAttribute("download", "fixture.tar");
  await expect(downloadLink(dialog)).toHaveCSS("border-top-style", "solid");
  await expect(downloadLink(dialog)).toHaveCSS("border-top-width", "1px");
  await expect(downloadLink(dialog)).not.toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  const printReceipt = dialog.getByRole("button", { name: "打印小票", exact: true });
  const receiptRpc = "https://k8s.testnet.json-rpc.injective.network/**";
  const paymentBlockHash = "0x" + "e".repeat(64);
  await page.route(receiptRpc, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    const { method, id } = route.request().postDataJSON();
    const result = method === "eth_getTransactionReceipt" ? {
      transactionHash: originalTransaction, status: "0x1", blockNumber: "0x100", blockHash: paymentBlockHash,
      gasUsed: toHex(4596001), effectiveGasPrice: toHex(160000000), logs: [],
    } : method === "eth_getBlockByHash" ? { hash: paymentBlockHash, number: "0x100", timestamp: "0x6a000000" } : null;
    if (!result) return route.fallback();
    return route.fulfill({ headers: apiHeaders, json: { jsonrpc: "2.0", id, result } });
  });
  await printReceipt.click();
  const receiptPreview = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "打印小票" }) });
  const paper = receiptPreview.getByRole("combobox", { name: "纸张", exact: true });
  const receiptMeme = receiptPreview.locator(".suite-receipt-payment img");
  const expectedMeme = "/injective-ninja/injminininja-07.png";
  await paper.selectOption("30");
  await expect(receiptPreview.getByText("0.00074 INJ", { exact: true })).toBeVisible();
  await expect(receiptPreview.getByText("0.10074 INJ", { exact: true })).toBeVisible();
  await expect(receiptPreview.getByText("1 WINJ = 1 INJ", { exact: true })).toBeVisible();
  await expect(receiptPreview.getByRole("heading", { name: "Injective CypherOS Invoice" })).toHaveCSS("text-align", "center");
  await expect(receiptPreview.getByText("Website: igit.xyz", { exact: true })).toHaveCSS("text-align", "right");
  await expect(receiptPreview.getByText("Paid at", { exact: true })).toBeVisible();
  await expect(receiptPreview.getByText("2026-05-10 03:48:16 UTC+0", { exact: true })).toBeVisible();
  await expect(receiptPreview.getByRole("link", { name: "#256", exact: true })).toHaveAttribute("href", explorer + "/block/256");
  await expect(receiptPreview.getByText("Finalized block", { exact: true })).toHaveCount(0);
  await expect(receiptPreview.getByRole("link", { name: /Scan transaction/ })).toHaveAttribute("href", explorer + "/tx/" + originalTransaction);
  await expect(receiptPreview.getByRole("article")).toHaveCSS("font-family", /JetBrains Mono Variable/);
  await expect(receiptPreview.getByText(files[0].path, { exact: true })).toBeVisible();
  const exportPdf = receiptPreview.getByRole("button", { name: "下载 PDF" });
  for (const [format, mediaBox] of [["30", "/MediaBox [0 0 85.039"], ["a4", "/MediaBox [0 0 595.275"]]) {
    await paper.selectOption(format);
    await expect(receiptMeme).toHaveAttribute("src", expectedMeme);
    const exported = page.waitForEvent("download");
    await exportPdf.click();
    const pdf = await exported;
    expect(pdf.suggestedFilename()).toBe(`igit-receipt-${orderId}.pdf`);
    const content = (await readFile((await pdf.path())!)).toString("latin1");
    expect(content).toContain("%PDF-");
    expect(content).toContain(mediaBox);
    expect(content).toContain(explorer + "/tx/" + originalTransaction);
  }
  await receiptPreview.getByRole("button", { name: "关闭小票预览" }).click();
  await expect(receiptPreview).toBeHidden();
  await printReceipt.click();
  await expect(receiptMeme).toHaveAttribute("src", expectedMeme);
  await receiptPreview.getByRole("button", { name: "关闭小票预览" }).click();
  await recovery(dialog).click();
  const orderTable = dialog.getByRole("table", { name: "订单信息" });
  await expect(orderTable.getByRole("row", { name: "订单号 " + orderId })).toBeVisible();
  await expect(orderTable.getByRole("row", { name: "买家地址 " + buyer })).toBeVisible();
  await expect(orderTable.getByRole("row", { name: "状态 付款已核验" })).toBeVisible();
  const receiptTable = dialog.getByRole("table", { name: "链上回执" });
  const transactionLink = receiptTable.getByRole("link", { name: originalTransaction, exact: true });
  const blockLink = receiptTable.getByRole("link", { name: "256", exact: true });
  await expect(transactionLink).toHaveAttribute("href", `${explorer}/tx/${originalTransaction}`);
  await expect(blockLink).toHaveAttribute("href", `${explorer}/block/256`);
  for (const link of [transactionLink, blockLink]) {
    await expect(link).toHaveAttribute("target", "_blank");
    const textColor = await link.evaluate(node => getComputedStyle(node.parentElement!).color);
    await expect(link).toHaveCSS("color", textColor);
    await link.hover();
    await expect(link).toHaveCSS("color", textColor);
  }
  await checkLayout(dialog);
  await assertCloseOnly(page, dialog);
  expect(requests).toEqual(["challenge", "order", "payment-submitted", "settle-cypheros", "challenge", "access"]);
  expect(await page.evaluate(() => (window as any).fixturePayments)).toBe(1);

  expect(await buttonSize(close(dialog))).toEqual({ width: 24, height: 24 });
  await close(dialog).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Verified Release", { exact: true })).toHaveCount(0);
  await expect(redownloadLink(page).locator("svg")).toHaveCount(0);
  expect(await buttonSize(redownloadLink(page))).toEqual(await buttonSize(paymentDetails(page)));
  const walletRequests = await page.evaluate(() => (window as any).checkoutFixture.requests);
  const sidebar = page.getByRole("complementary", { name: "File navigation" });
  const preview = page.getByRole("region", { name: "Code preview" });
  const branch = sidebar.getByRole("combobox", { name: "Branch or tag" });
  await expect(branch).toContainText("Fixed Release");
  expect((await sidebar.boundingBox())!.x).toBeLessThan((await preview.boundingBox())!.x);
  await branch.click();
  await page.getByRole("option", { name: "main", exact: true }).click();
  await expect(preview).toContainText(branchTip);
  await expect(sidebar.getByRole("button", { name: "docs", exact: true })).toHaveCount(0);
  await preview.getByRole("button", { name: "View Release files" }).click();
  await branch.click();
  await page.getByRole("option", { name: "release-demo", exact: true }).click();
  await expect(branch).toContainText("release-demo");
  await branch.click();
  await page.getByRole("option", { name: "v1.0", exact: true }).click();
  await expect(preview.getByRole("table", { name: "Release files" })).toBeVisible();
  await sidebar.getByRole("button", { name: "Expand docs", exact: true }).click();
  const file = sidebar.getByRole("button", { name: files[0].path.slice("docs/".length), exact: true });
  await file.click();
  await expect(file).toHaveAttribute("aria-current", "page");
  await expect(preview.getByLabel("File contents")).toHaveText(files[0].bytes.toString().trim());
  await repoTab(page, "Commits").click();
  const commits = page.getByRole("table", { name: "Published commits" });
  for (const sha of [commit, previousCommit, branchTip]) await expect(commits).toContainText(sha);
  await repoTab(page, "Refs").click();
  const refs = page.getByRole("table", { name: "Repository refs" });
  await expect(refs.getByRole("row", { name: /refs\/heads\/main/ })).toContainText(branchTip);
  await expect(refs.getByRole("row", { name: /refs\/heads\/release-demo/ })).toContainText(commit);
  await expect(refs.getByRole("row", { name: /refs\/tags\/v1\.0/ })).toContainText(commit);
  await repoTab(page, "Release").click();
  await expect(page.getByRole("region", { name: "Fixture Release" })).toContainText("fixture.tar");
  await repoTab(page, "Code").click();
  await expect(preview.getByLabel("File contents")).toHaveText(files[0].bytes.toString().trim());
  const expectRedownload = async (link: Locator) => {
    const result = page.waitForEvent("download");
    await link.click();
    const repeated = await result;
    expect(repeated.suggestedFilename()).toBe("fixture.tar");
    expect(await readFile((await repeated.path())!)).toEqual(bytes);
  };
  await expectRedownload(redownloadLink(page));
  await expect(dialog).toBeHidden();
  await paymentDetails(page).click();
  await expect(redownloadLink(dialog).locator("svg")).toBeVisible();
  await expectRedownload(redownloadLink(dialog));
  await expect(dialog).toBeVisible();
  expect(requests).toEqual(["challenge", "order", "payment-submitted", "settle-cypheros", "challenge", "access"]);
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).toEqual(walletRequests);
  expect(await page.evaluate(() => (window as any).fixturePayments)).toBe(1);

  await page.reload();
  await repoTab(page, "Code").click();
  await expect(page.getByText("Sign with your wallet to reopen this Release.")).toBeVisible();
  await readTrigger(page).click();
  requests.length = 0;
  await dialogFor(page).getByRole("button", { name: "重新读取" }).click();
  await expect(downloadLink(dialogFor(page))).toBeVisible();
  await printReceipt.click();
  await expect(receiptMeme).toHaveAttribute("src", expectedMeme);
  await receiptPreview.getByRole("button", { name: "关闭小票预览" }).click();
  await close(dialogFor(page)).click();
  await expect(sidebar.getByRole("button", { name: "docs", exact: true })).toBeVisible();
  expect(requests).toEqual(["challenge", "access"]);
  expect(await page.evaluate(() => (window as any).fixturePayments)).toBeUndefined();
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).not.toContain("eth_sendTransaction");

  const reopened = await context.newPage();
  await mockRepository(reopened, () => release);
  await mockRabby(reopened);
  await page.close();
  await reopened.goto(repositoryUrl);
  await expect(readTrigger(reopened)).toBeEnabled();
});

test("imports an old backup and validates the original order with a signature", async ({ page }) => {
  const release = publication();
  const key = await encryptionIdentity();
  await page.addInitScript(({ directory, resource }) =>
    localStorage.setItem(["igit-v5-release-key", directory, resource].join(":"), "saved"), { directory, resource });
  await mockRepository(page, () => release);
  await mockRabby(page);
  const { requests, state } = await mockOrders(page, () => release);
  Object.assign(state, { key: key.publicKey, status: "settled" });
  const dialog = await openCheckout(page);
  await expect(dialog.getByText("密钥已保存在此浏览器")).toHaveCount(0);
  await importKey(dialog, { broken: true });
  await expect(dialog.getByRole("alert")).toContainText("KEY-INVALID");
  await importKey(dialog, key);
  await expect(dialog.getByText("读取密钥已载入。", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "在此浏览器保存读取密钥" }).click();
  await expect(dialog.getByText("密钥已保存在此浏览器")).toBeVisible();
  await page.reload();
  await purchaseTrigger(page).click();
  await expect(dialog.getByRole("button", { name: "继续结账" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "签名查询订单后继续" })).toBeVisible();
  await recovery(dialog).click();
  const lookup = dialog.getByRole("button", { name: "签名查询原订单", exact: true });
  const actions = dialog.getByRole("heading", { name: "恢复操作", exact: true });
  await lookup.click();
  await expect(actions).toBeHidden();
  await expect(lookup).toBeHidden();
  await expect(dialog.getByRole("button", { name: "生成恢复密钥", exact: true })).toBeHidden();
  await expect(dialog.getByRole("button", { name: "导入备份", exact: true })).toBeHidden();
  await expect(dialog.getByRole("table", { name: "订单信息" })).toBeVisible();
  await expect(dialog.getByRole("table", { name: "链上回执" })).toBeVisible();
  await dialog.getByRole("button", { name: "重新读取" }).click();
  await expect(downloadLink(dialog)).toBeVisible();
  expect(requests).toEqual(["challenge", "release-orders", "challenge", "access"]);

  await page.reload();
  await readTrigger(page).click();
  await recovery(dialog).click();
  await expect(actions).toBeHidden();
  await expect(dialog.getByRole("heading", { name: "读取密钥", exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("导入读取密钥")).toBeHidden();

  state.key = (await encryptionIdentity()).publicKey;
  await dialog.getByRole("button", { name: "重新读取" }).click();
  await expect(dialog.getByRole("alert")).toContainText("ACCESS_DENIED");
  await expect(actions).toBeVisible();
  await expect(lookup).toBeEnabled();
  await expect(dialog.getByLabel("导入读取密钥")).toBeVisible();
});

test.describe("mobile checkout", () => {
  test.use({ viewport: { width: 390, height: 650 }, hasTouch: true, reducedMotion: "reduce" });

  test("recovers a lost key and isolates wallet, chain and Release state", async ({ page }) => {
    let release = publication();
    await mockRepository(page, () => release);
    await mockRabby(page);
    const { requests, state } = await mockOrders(page, () => release);
    Object.assign(state, { key: (await encryptionIdentity()).publicKey, status: "settled" });
    const dialog = await openCheckout(page);
    await recovery(dialog).click();
    await expect(dialog.getByLabel("导入读取密钥")).toBeVisible();
    await dialog.getByRole("button", { name: "签名查询原订单" }).click();
    const recover = dialog.getByRole("button", { name: "核验原订单并恢复密钥" });
    await expect(recover).toBeEnabled();
    await checkLayout(dialog);
    await assertCloseOnly(page, dialog, true);
    await recover.click();
    await dialog.getByRole("button", { name: "在此浏览器保存读取密钥" }).click();
    await dialog.getByRole("button", { name: "重新读取" }).click();
    await expect(downloadLink(dialog)).toBeVisible();
    expect(await buttonSize(close(dialog))).toEqual({ width: 24, height: 24 });
    await close(dialog).tap();
    await expect(dialog).toBeHidden();
    await expect(redownloadLink(page)).toBeVisible();
    expect(await buttonSize(redownloadLink(page))).toEqual(await buttonSize(paymentDetails(page)));
    const sidebar = page.getByRole("complementary", { name: "File navigation" });
    const preview = page.getByRole("region", { name: "Code preview" });
    expect((await sidebar.boundingBox())!.y).toBeLessThan((await preview.boundingBox())!.y);
    await preview.getByRole("button", { name: "docs", exact: true }).tap();
    await sidebar.getByRole("button", { name: files[0].path.slice("docs/".length), exact: true }).tap();
    await expect(preview.getByLabel("File contents")).toHaveText(files[0].bytes.toString().trim());
    expect(await page.locator(".suite-v5-page").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await paymentDetails(page).click();
    await expect(redownloadLink(dialog)).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "读取密钥", exact: true })).toHaveCount(0);
    await checkLayout(dialog);
    await assertCloseOnly(page, dialog, true);
    const receiptTable = dialog.getByRole("table", { name: "链上回执" });
    const transaction = receiptTable.getByText(originalTransaction, { exact: true });
    await expect(transaction).toBeVisible();
    expect(await transaction.evaluate(node => node.getClientRects().length)).toBeGreaterThan(1);
    const archiveDetails = dialog.getByRole("table", { name: "归档详情" });
    const archiveHash = archiveDetails.getByText(sha256(archive), { exact: true });
    await expect(archiveHash).toBeVisible();
    expect(await archiveHash.evaluate(node => node.getClientRects().length)).toBeGreaterThan(1);
    for (const name of ["归档详情", "订单信息", "链上回执"]) {
      const table = dialog.getByRole("table", { name });
      expect(await table.evaluate(node => node.parentElement!.scrollWidth - node.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
    }
    const container = dialog.getByRole("table", { name: "已验证的包内文件" }).locator("..");
    expect(await container.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
    await container.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    expect(await container.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    await expect(close(dialog)).toBeInViewport();
    const activeKey = state.key;
    state.failRecovery = true;
    const chooser = page.waitForEvent("filechooser");
    await dialog.getByRole("button", { name: "导入备份" }).click();
    await (await chooser).setFiles({
      name: "igit-v5-reading-key.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(await encryptionIdentity())),
    });
    await expect(dialog.getByText(/候选密钥会/)).toBeVisible();
    await dialog.getByRole("button", { name: "放弃候选密钥" }).click();
    await dialog.getByRole("button", { name: "生成恢复密钥" }).click();
    await expect(dialog.getByText(/候选密钥会/)).toBeVisible();
    await dialog.getByRole("button", { name: "签名查询原订单" }).click();
    await recover.click();
    await expect(dialog.getByRole("alert")).toContainText("REQUEST_FAILED");
    expect(state.key).toBe(activeKey);
    await page.evaluate((otherBuyer) => (window as any).checkoutFixture.setAccount(otherBuyer), otherBuyer);
    await expect(redownloadLink(dialog)).toHaveCount(0);
    await expect(dialog.getByText("付款已核验")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "生成读取密钥" })).toBeEnabled();
    await close(dialog).tap();
    await expect(page.getByRole("heading", { name: "Release locked" })).toBeVisible();
    await expect(sidebar).toHaveCount(0);
    for (const tab of ["Commits", "Refs"]) {
      await repoTab(page, tab).tap();
      await expect(page.getByRole("heading", { name: "Release locked" })).toBeVisible();
      await expect(page.getByRole("table")).toHaveCount(0);
    }
    await page.evaluate((buyer) => (window as any).checkoutFixture.setAccount(buyer), buyer);
    await readTrigger(page).click();
    await expect(dialog.getByRole("button", { name: "重新读取" })).toBeEnabled();
    await dialog.getByRole("button", { name: "重新读取" }).click();
    await expect(downloadLink(dialog)).toBeVisible();
    await page.evaluate(() => (window as any).checkoutFixture.setChain("0x1"));
    await expect(dialog.getByRole("button", { name: "切换到链 1439" })).toBeEnabled();
    await expect(dialog.getByRole("button", { name: "重新读取" })).toHaveCount(0);
    await close(dialog).tap();
    await expect(page.getByRole("heading", { name: "Release locked" })).toBeVisible();
    await page.evaluate(() => (window as any).checkoutFixture.setChain("0x59f"));
    await expect(readTrigger(page)).toBeEnabled();
    release = publication("e".repeat(32));
    await page.reload();
    await expect(page.getByRole("heading", { name: "Release locked" })).toBeVisible();
    await purchaseTrigger(page).click();
    await expect(dialog.getByRole("button", { name: "生成读取密钥" })).toBeEnabled();
    await expect(downloadLink(dialog)).toHaveCount(0);
    expect(requests).not.toContain("order");
    expect(requests).not.toContain("settle-cypheros");
  });
});

test("resumes a submitted transaction through close and refresh without an order probe", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page);
  const { requests, state } = await mockOrders(page, () => release);
  const key = await encryptionIdentity();
  Object.assign(state, { key: key.publicKey, status: "submitted", pending: true });
  const dialog = await openCheckout(page);
  await importKey(dialog, key);
  await expect(dialog.getByText("读取密钥已载入。", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "在此浏览器保存读取密钥" }).click();
  await dialog.getByRole("button", { name: "签名查询原订单" }).click();
  const query = dialog.getByRole("button", { name: "查询原交易" });
  await query.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(dialog.getByRole("alert")).toContainText("PAYMENT_PENDING");
  await expect(query).toBeEnabled();
  expect(requests).toEqual(["challenge", "release-orders", "settle-cypheros"]);
  await page.reload();
  await purchaseTrigger(page).click();
  await expect(query).toBeEnabled();
  state.pending = false;
  await query.click();
  await expect(downloadLink(dialog)).toBeVisible();
  expect(requests).toEqual(["challenge", "release-orders", "settle-cypheros", "settle-cypheros", "challenge", "access"]);
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).not.toContain("eth_sendTransaction");
});

test("closing during a wallet transaction preserves the returned hash and prevents continued spending", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page);
  await mockPaymentModule(page, true);
  const { requests } = await mockOrders(page, () => release);
  const dialog = await openCheckout(page);
  await dialog.getByRole("button", { name: "生成读取密钥" }).click();
  await dialog.getByRole("button", { name: "继续结账" }).click();
  await page.evaluate(() => {
    const fixture = (window as any).checkoutFixture;
    fixture.send = () => new Promise(resolve => { fixture.resolveSend = resolve; });
  });
  await dialog.getByRole("button", { name: "确认支付 0.1 WINJ" }).click();
  await expect.poll(() => page.evaluate(() => Boolean((window as any).checkoutFixture.resolveSend))).toBe(true);
  await close(dialog).click();
  await page.evaluate(transaction => (window as any).checkoutFixture.resolveSend(transaction), originalTransaction);
  const fundingKey = ["igit-cypheros", 1439, directory, buyer, "funding"].join(":");
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), fundingKey)).toBe(JSON.stringify({ transaction: originalTransaction }));
  await purchaseTrigger(page).click();
  await expect(dialog.getByRole("button", { name: "继续原订单" })).toBeEnabled();
  expect(requests).toEqual(["challenge", "order"]);
  expect(await page.evaluate(() => (window as any).fixturePayments)).toBeUndefined();
});

test("failed archive verification leaves a read retry and no download", async ({ page }) => {
  const release = publication(resource, true);
  await mockRepository(page, () => release);
  await mockRabby(page);
  const { state } = await mockOrders(page, () => release);
  const key = await encryptionIdentity();
  Object.assign(state, { key: key.publicKey, status: "settled" });
  const dialog = await openCheckout(page);
  await importKey(dialog, key);
  await expect(dialog.getByText("读取密钥已载入。", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "签名查询原订单" }).click();
  await dialog.getByRole("button", { name: "重新读取" }).click();
  await expect(dialog.getByRole("alert")).toContainText("RELEASE_ARCHIVE_INVALID");
  await expect(downloadLink(dialog)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "重新读取" })).toBeEnabled();
});

test("wrong chain blocks signing and wallet switch rejection remains actionable", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page, "0x1");
  const dialog = await openCheckout(page);
  await expect(dialog).toContainText("网络不匹配");
  await dialog.getByRole("button", { name: "切换到链 1439" }).click();
  await expect(dialog.getByRole("alert")).toContainText("WALLET-NETWORK-4001");
  await expect(dialog.getByRole("button", { name: "切换到链 1439" })).toBeEnabled();
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).not.toContain("personal_sign");
});

async function mockWalletConnectSdk(page: Page) {
  await page.route("**/src/lib/walletconnect.ts*", async route => {
    const response = await route.fetch();
    const body = (await response.text())
      .replaceAll("import.meta.env.VITE_WALLETCONNECT_PROJECT_ID", '"fixture-project"')
      .replace(/import\("[^"]*@walletconnect_ethereum-provider[^"]*"\)/g, 'import("/fixture-walletconnect-sdk.js")');
    await route.fulfill({ response, body });
  });
  await page.route("**/fixture-walletconnect-sdk.js", route => route.fulfill({
    contentType: "text/javascript",
    body: [
      "const fixture = window.fixtureWalletConnect = { attempts: [], disconnects: [], cleanups: [], expired: [], providers: [], signatures: [] };",
      "const buyer = " + JSON.stringify(buyer) + ";",
      "function session(topic, address, methods = ['personal_sign', 'eth_sendTransaction']) {",
      "  return { topic, expiry: Math.floor(Date.now() / 1000) + 3600, namespaces: { eip155: {accounts: ['eip155:1439:' + address], methods} } };",
      "}",
      "export default class Provider {",
      "  static async init({ customStoragePrefix }) {",
      "    const provider = new Provider(customStoragePrefix); fixture.providers.push(provider);",
      "    const restored = window.fixtureRestoredWalletConnect;",
      "    if (restored?.prefix === customStoragePrefix) {",
      "      provider.accounts = [buyer]; provider.session = session('restored', buyer, restored.methods);",
      "    }",
      "    return provider;",
      "  }",
      "  constructor(prefix) {",
      "    this.prefix = prefix; this.accounts = []; this.events = new Map(); this.isWalletConnect = true;",
      "    this.signer = {",
      "      client: { on: this.on.bind(this), off: this.off.bind(this), proposal: { getAll: () => this.pending ? [{ id: this.pending }] : [] },",
      "        core: { expirer: { set: id => fixture.expired.push(id) }, relayer: { transportClose: async () => {} } } },",
      "      cleanupPendingPairings: async () => { fixture.cleanups.push(prefix); },",
      "    };",
      "  }",
      "  on(event, fn) { if (!this.events.has(event)) this.events.set(event, new Set()); this.events.get(event).add(fn); }",
      "  off(event, fn) { this.events.get(event)?.delete(fn); }",
      "  emit(event, value) { this.events.get(event)?.forEach(fn => fn(value)); }",
      "  async request({ method, params }) {",
      "    if (method === 'eth_chainId') return 1439;",
      "    if (method === 'eth_accounts') return this.accounts;",
      "    if (method === 'personal_sign') return new Promise(resolve => {",
      "      const received = { topic: this.session?.topic, chainId: 'eip155:1439', request: { method, params } };",
      "      fixture.signatures.push({ sent: () => this.events.get('session_request_sent')?.forEach(fn => fn(received)), approve: () => resolve('0x1234') });",
      "    });",
      "    throw new Error(method);",
      "  }",
      "  async connect() {",
      "    const id = fixture.attempts.length + 1; this.pending = id;",
      "    const listeners = [...(this.events.get('display_uri') ?? [])];",
      "    await new Promise((resolve, reject) => {",
      "      const emit = uri => listeners.forEach(fn => fn(uri));",
      "      fixture.attempts.push({ prefix: this.prefix, emit,",
      "        approve: (address = buyer) => { this.pending = 0; this.accounts = [address]; this.session = session('session-' + id, address); resolve(); },",
      "        reject: () => { this.pending = 0; reject(new Error('fixture denied the request')); } });",
      "      emit('wc:fixture-' + id);",
      "    });",
      "  }",
      "  async disconnect() {",
      "    fixture.disconnects.push(this.session?.topic); this.session = undefined; this.accounts = [];",
      "  }",
      "}",
    ].join("\n"),
  }));
}

test("WalletConnect replaces a saved session that lacks signing permission", async ({ page }) => {
  const release = publication();
  await page.addInitScript(() => {
    localStorage.setItem("igit-wallet-provider", "walletconnect");
    Object.assign(window, { fixtureRestoredWalletConnect: { prefix: "", methods: ["eth_sendTransaction"] } });
  });
  await mockRepository(page, () => release);
  await mockWalletConnectSdk(page);
  const dialog = await openCheckout(page);
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect?.disconnects)).toEqual(["restored"]);
  await dialog.getByRole("button", { name: "连接钱包", exact: true }).click();
  await dialog.getByRole("button", { name: "Scan with WalletConnect" }).click();
  await expect(dialog.getByRole("img", { name: "WalletConnect pairing QR code" })).toBeVisible();
  await page.evaluate(() => (window as any).fixtureWalletConnect.attempts[0].approve());
  await expect(dialog.getByText(/WalletConnect · 0x000000…0003/)).toBeVisible();
});

test("WalletConnect lookup can reconnect without submitting an abandoned signature or creating an order", async ({ page }) => {
  const release = publication();
  await page.addInitScript(() => {
    localStorage.setItem("igit-wallet-provider", "walletconnect");
    Object.assign(window, { fixtureRestoredWalletConnect: { prefix: "" } });
  });
  await mockRepository(page, () => release);
  await mockWalletConnectSdk(page);
  const { requests } = await mockOrders(page, () => release);
  const dialog = await openCheckout(page);
  await expect(dialog.getByText(/WalletConnect · 0x000000…0003/)).toBeVisible();
  await dialog.getByRole("button", { name: "生成读取密钥" }).click();
  await dialog.getByRole("button", { name: "在此浏览器保存读取密钥" }).click();
  await expect(dialog.getByText("密钥已保存在此浏览器")).toBeVisible();
  const lookup = dialog.getByRole("button", { name: "签名查询原订单" });
  await dialog.getByRole("button", { name: "订单详情与恢复" }).click();
  await lookup.click();
  await expect(dialog.getByText("正在通过 WalletConnect 发送订单查询签名请求…")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect.signatures.length)).toBe(1);
  await page.evaluate(() => (window as any).fixtureWalletConnect.signatures[0].sent());
  await expect(dialog.getByText(/等待手机钱包响应/)).toBeVisible();
  await dialog.getByRole("button", { name: "重新连接钱包" }).click();
  await dialog.getByRole("button", { name: "Scan with WalletConnect" }).click();
  await expect(dialog.getByRole("img", { name: "WalletConnect pairing QR code" })).toBeVisible();
  await page.evaluate(() => (window as any).fixtureWalletConnect.attempts[0].approve());
  await expect(saveReadingKey(dialog)).toBeDisabled();
  await expect(keySavedStatus(dialog)).toHaveCount(0);

  await dialog.getByRole("button", { name: "订单详情与恢复" }).click();
  await lookup.click();
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect.signatures.length)).toBe(2);
  await page.evaluate(() => {
    const { signatures } = (window as any).fixtureWalletConnect;
    signatures[0].sent();
    signatures[0].approve();
  });
  await expect(dialog.getByText("正在通过 WalletConnect 发送订单查询签名请求…")).toBeVisible();
  await page.evaluate(() => {
    const fixture = (window as any).fixtureWalletConnect;
    const signature = fixture.signatures[1];
    const provider = fixture.providers.at(-1);
    signature.sent();
    provider.emit("accountsChanged", [...provider.accounts]);
    provider.emit("chainChanged", "0x59f");
    provider.emit("chainChanged", 1439);
    signature.approve();
  });
  await expect(dialog.getByText("当前钱包没有此 Release 的订单，可以继续结账。")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "继续结账 · 0.1 WINJ" })).toBeVisible();
  expect(requests).toEqual(["challenge", "challenge", "release-orders"]);

  await lookup.click();
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect.signatures.length)).toBe(3);
  await page.evaluate(() => {
    const fixture = (window as any).fixtureWalletConnect;
    const provider = fixture.providers.at(-1);
    provider.emit("chainChanged", "0x1");
    provider.emit("chainChanged", "0x59f");
    fixture.signatures[2].approve();
  });
  await expect(dialog.getByRole("alert")).toContainText("钱包网络已变更");
  expect(requests).toEqual(["challenge", "challenge", "release-orders", "challenge"]);
});

test("WalletConnect reconnect stays disabled while the verified download is available", async ({ page }) => {
  const release = publication();
  await page.addInitScript(() => {
    localStorage.setItem("igit-wallet-provider", "walletconnect");
    Object.assign(window, { fixtureRestoredWalletConnect: { prefix: "" } });
  });
  await mockRepository(page, () => release);
  await mockWalletConnectSdk(page);
  const { state, requests } = await mockOrders(page, () => release);
  const key = await encryptionIdentity();
  Object.assign(state, { key: key.publicKey, status: "settled" });
  const dialog = await openCheckout(page);
  const reconnect = dialog.getByRole("button", { name: "重新连接钱包" });
  await expect(reconnect).toBeEnabled();
  await importKey(dialog, key);
  await expect(dialog.getByText("读取密钥已载入。", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "签名查询原订单" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect.signatures.length)).toBe(1);
  await page.evaluate(() => (window as any).fixtureWalletConnect.signatures[0].approve());
  await expect(reconnect).toBeEnabled();
  await dialog.getByRole("button", { name: "重新读取" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect.signatures.length)).toBe(2);
  await page.evaluate(() => (window as any).fixtureWalletConnect.signatures[1].approve());
  await expect(downloadLink(dialog)).toBeEnabled();
  await expect(reconnect).toBeDisabled();
  await close(dialog).click();
  await paymentDetails(page).click();
  await expect(redownloadLink(dialog)).toBeVisible();
  await expect(reconnect).toBeDisabled();
  expect(requests).toEqual(["challenge", "release-orders", "challenge", "access"]);
});

test("both WalletConnect entries cancel, immediately reopen, isolate late approvals and reuse valid sessions", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockWalletConnectSdk(page);
  await mockRabby(page, "0x59f", false);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(repositoryUrl);
  const dialog = dialogFor(page);
  const globalOpen = page.getByRole("button", { name: "Connect wallet", exact: true });
  const start = () => dialog.getByRole("button", { name: "Scan with WalletConnect" }).click();
  const qr = dialog.getByRole("img", { name: "WalletConnect pairing QR code" });
  const qrPath = async () => qr.locator("path").last().getAttribute("d");

  await globalOpen.click();
  await start();
  await expect(qr).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel pairing" }).click();
  await start();
  await expect(qr).toBeVisible();
  const second = await qrPath();
  await page.evaluate(() => (window as any).fixtureWalletConnect.attempts[0].emit("wc:late-uri"));
  expect(await qrPath()).toBe(second);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 650 });
  await purchaseTrigger(page).click();
  await dialog.getByRole("button", { name: "尚未连接钱包" }).press("Enter");
  await expect(dialog.getByRole("heading", { name: "选择付款钱包" })).toBeVisible();
  await checkLayout(dialog);
  await start();
  await expect(qr).toBeVisible();
  const third = await qrPath();
  expect(third).not.toBe(second);
  await assertCloseOnly(page, dialog);
  await page.evaluate(otherBuyer => (window as any).fixtureWalletConnect.attempts[1].approve(otherBuyer), otherBuyer);
  await expect.poll(() => page.evaluate(() => (window as any).fixtureWalletConnect.disconnects)).toEqual(["session-2"]);
  expect(await qrPath()).toBe(third);
  await page.evaluate(() => (window as any).fixtureWalletConnect.attempts[2].reject());
  await expect(dialog.getByText("Pairing is unavailable. Try again.")).toBeVisible();
  await dialog.getByRole("button", { name: "Back to wallets" }).click();
  await start();
  await expect(qr).toBeVisible();
  await dialog.getByRole("button", { name: "返回付款" }).click();
  await dialog.getByRole("button", { name: "连接钱包", exact: true }).click();
  await start();
  await expect(qr).toBeVisible();
  await page.evaluate(() => (window as any).fixtureWalletConnect.attempts[4].approve());
  await expect(dialog.getByText(/WalletConnect · 0x000000…0003/)).toBeVisible();
  await close(dialog).click();

  // Exercise the actual shared pairing logic with an already approved provider.
  expect(await page.evaluate(async () => {
    const { connectWalletConnect } = await import("/src/lib/walletconnect.ts");
    const provider = await connectWalletConnect(() => {});
    return provider.session?.topic;
  })).toBe("session-5");
  expect(await page.evaluate(() => (window as any).fixtureWalletConnect.attempts.length)).toBe(5);
  expect(await page.evaluate(() => [...new Set((window as any).fixtureWalletConnect.expired)])).toEqual([1, 2, 4]);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: /WalletConnect · inj1/ }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await globalOpen.click();
  await start();
  await expect(qr).toBeVisible();
  await page.evaluate(() => (window as any).fixtureWalletConnect.attempts[5].approve());
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: /WalletConnect · inj1/ }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();

  await purchaseTrigger(page).click();
  await dialog.getByRole("button", { name: "尚未连接钱包" }).press("Space");
  await dialog.getByRole("button", { name: "Connect Rabby" }).click();
  await expect(dialog.getByText(/Rabby · 0x000000…0003/)).toBeVisible();
  expect(await page.evaluate(() => (window as any).checkoutFixture.requests)).toContain("eth_requestAccounts");
});

test("closing the payment confirmation cancels it and keeps the original order", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page);
  await mockPaymentModule(page);
  const { requests } = await mockOrders(page, () => release);
  const dialog = await openCheckout(page);
  await dialog.getByRole("button", { name: "生成读取密钥" }).click();
  await dialog.getByRole("button", { name: "继续结账" }).click();
  const confirm = dialog.getByRole("button", { name: "确认支付 0.1 WINJ" });
  await expect(confirm).toBeVisible();
  await assertCloseOnly(page, dialog);
  await close(dialog).click();
  await expect(dialog).toBeHidden();
  await purchaseTrigger(page).click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "继续原订单" })).toBeEnabled();
  expect(requests).toEqual(["challenge", "order"]);
  expect(await page.evaluate(() => (window as any).fixturePayments)).toBeUndefined();
});

test("unavailable browser storage still allows backup import and signed read", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page);
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get: () => { throw new Error("Storage unavailable in fixture"); } });
  });
  const { requests, state } = await mockOrders(page, () => release);
  const key = await encryptionIdentity();
  Object.assign(state, { key: key.publicKey, status: "settled" });
  const dialog = await openCheckout(page);
  await expect(dialog.getByText(/浏览器存储不可用/)).toBeVisible();
  await importKey(dialog, key);
  await expect(dialog.getByText("读取密钥已载入。", { exact: true })).toBeVisible();
  const backup = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载读取密钥" }).click();
  expect(JSON.parse(await readFile((await (await backup).path())!, "utf8"))).toEqual(key);
  await dialog.getByRole("button", { name: "签名查询原订单" }).click();
  await dialog.getByRole("button", { name: "重新读取" }).click();
  await expect(downloadLink(dialog)).toBeVisible();
  expect(requests).toEqual(["challenge", "release-orders", "challenge", "access"]);
});

test("changing account while a signature is open prevents posting the stale order", async ({ page }) => {
  const release = publication();
  await mockRepository(page, () => release);
  await mockRabby(page);
  const { requests } = await mockOrders(page, () => release);
  const dialog = await openCheckout(page);
  await dialog.getByRole("button", { name: "生成读取密钥" }).click();
  await page.evaluate(() => {
    const fixture = (window as any).checkoutFixture;
    fixture.sign = () => new Promise(resolve => { fixture.resolveSign = resolve; });
  });
  await dialog.getByRole("button", { name: "继续结账" }).click();
  await expect.poll(() => page.evaluate(() => Boolean((window as any).checkoutFixture.resolveSign))).toBe(true);
  await page.evaluate(next => {
    const fixture = (window as any).checkoutFixture;
    fixture.setAccount(next);
    fixture.resolveSign("0x" + "a".repeat(130));
  }, otherBuyer);
  await expect(dialog.getByRole("button", { name: "生成读取密钥" })).toBeEnabled();
  expect(requests).toEqual(["challenge"]);
});
