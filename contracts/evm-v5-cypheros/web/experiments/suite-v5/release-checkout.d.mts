export interface CheckoutProfile {
  version: number;
  origin: string;
  apiBase: string;
  webOrigin: string;
  chainId: number;
  directory: string;
  publisher: `0x${string}`;
  objectOrigin: string;
  cypherosTestnet: boolean;
}

export interface ReadingKey {
  publicKey: string;
  privateKey: string;
}

export interface ReleaseOrder {
  id: string;
  createdAt?: number;
  status?: 'pending' | 'submitted' | 'confirmed' | 'reverted' | 'rejected' | 'settled';
  transaction?: string;
  paymentCode?: string;
  paymentReceipt?: { block?: string; finalizedBlock?: string; finalized?: boolean };
  receipt?: { transaction: string; block: string; blockHash?: string };
  grantId?: string;
  keyMatches?: boolean;
}

export interface CheckoutOrder extends ReleaseOrder {
  buyer: string;
  recipient?: string;
  publicKey?: string;
  pool?: string;
}

export interface VerifiedArchiveFile {
  path: string;
  size: number;
  offset: number;
  sha256: string;
  gitBlobOid: string;
}

export interface ReleaseSigner {
  address: string;
  verifyAccount(): Promise<void>;
  signMessage(input: { message: string }): Promise<unknown>;
  sendTransaction(tx: object): Promise<unknown>;
}

interface VerifiedRelease {
  resource: string;
  digest: string;
  amount: string;
  filename: string;
  signature: string;
}

type CheckSession = () => void;

export function readingKeyMarker(profile: CheckoutProfile, release: VerifiedRelease): string;
export function importReadingKey(file: File): Promise<ReadingKey>;
export function validateReadingKey(key: ReadingKey): Promise<ReadingKey>;
export function encryptionIdentity(): Promise<ReadingKey>;
export function downloadJSON(value: object, name: string): void;
export function createReleaseCheckout(options: {
  profile: CheckoutProfile;
  release: VerifiedRelease;
  identity: ReadingKey;
  requestId: string;
  setStatus(message: string): void;
  showOrder(order: CheckoutOrder): void | Promise<void>;
  onDownload(payload: Uint8Array<ArrayBuffer>, digest: string, automatic: boolean, files: VerifiedArchiveFile[], sourceCommit: string): void;
  confirmPayment(message: string): boolean | Promise<boolean>;
  proofBase?: URL;
}): {
  checkout(wallet: ReleaseSigner, check: CheckSession): Promise<void>;
  findOrder(wallet: ReleaseSigner, check: CheckSession): Promise<CheckoutOrder>;
  settleOrder(wallet: ReleaseSigner, order: CheckoutOrder, transaction: string, check: CheckSession): Promise<void>;
  readRelease(wallet: ReleaseSigner, check: CheckSession, automatic?: boolean): Promise<void>;
  listOrders(wallet: ReleaseSigner, check: CheckSession): Promise<ReleaseOrder[]>;
  verifyOriginalPayment(wallet: ReleaseSigner, order: ReleaseOrder, transaction: string, check: CheckSession): Promise<void>;
  recoverKey(wallet: ReleaseSigner, order: ReleaseOrder, transaction: string, check: CheckSession): Promise<void>;
};
