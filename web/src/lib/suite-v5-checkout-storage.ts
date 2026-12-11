import { keccak256, stringToHex } from "viem";
import type { CheckoutOrder, ReadingKey } from "../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";

export interface CheckoutRecord {
  identity?: ReadingKey;
  order?: Omit<CheckoutOrder, "buyer">;
  requiresOrderLookup?: boolean;
}

const databaseName = "igit-suite-v5";
const storeName = "checkouts";
const hashedScopePattern = /^0x[0-9a-f]{64}$/i;
const addressPattern = /^0x[0-9a-f]{40}$/i;

export function checkoutStorageScope(runtimeScope: string): string {
  return keccak256(stringToHex(runtimeScope));
}

export function checkoutOrderForStorage(order: CheckoutOrder): Omit<CheckoutOrder, "buyer"> {
  const { buyer: _buyer, ...storedOrder } = order;
  return storedOrder;
}

function sanitizeCheckoutRecord(value: unknown): CheckoutRecord {
  if (!value || typeof value !== "object") return {};
  const record = value as CheckoutRecord;
  return {
    ...(record.identity ? { identity: record.identity } : {}),
    ...(record.order ? { order: checkoutOrderForStorage(record.order as CheckoutOrder) } : {}),
    ...(record.requiresOrderLookup === undefined ? {} : { requiresOrderLookup: record.requiresOrderLookup }),
  };
}

function legacyScopeKey(key: IDBValidKey): key is string {
  if (typeof key !== "string" || hashedScopePattern.test(key)) return false;
  try {
    const value = JSON.parse(key) as unknown;
    return Array.isArray(value) && value.length === 5
      && typeof value[0] === "string" && addressPattern.test(value[0])
      && Number.isSafeInteger(value[1])
      && value.slice(2).every((entry) => typeof entry === "string");
  } catch {
    return false;
  }
}

function openCheckoutDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(storeName);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("Checkout storage is blocked"));
    open.onsuccess = () => resolve(open.result);
  });
}

function migrateLegacyCheckoutRecords(db: IDBDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    const keysRequest = store.getAllKeys();
    keysRequest.onerror = () => reject(keysRequest.error);
    keysRequest.onsuccess = () => {
      for (const key of keysRequest.result) {
        if (!legacyScopeKey(key)) continue;
        const migratedKey = checkoutStorageScope(key);
        const legacyRecordRequest = store.get(key);
        legacyRecordRequest.onerror = () => reject(legacyRecordRequest.error);
        legacyRecordRequest.onsuccess = () => {
          const targetRecordRequest = store.get(migratedKey);
          targetRecordRequest.onerror = () => reject(targetRecordRequest.error);
          targetRecordRequest.onsuccess = () => {
            const existing = targetRecordRequest.result;
            const legacyRecord = sanitizeCheckoutRecord(legacyRecordRequest.result);
            store.put(sanitizeCheckoutRecord(existing ?? legacyRecord), migratedKey);
            store.delete(key);
          };
        };
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Checkout storage migration failed"));
    tx.onerror = () => reject(tx.error ?? new Error("Checkout storage migration failed"));
  });
}

export async function migrateLegacyCheckoutStorage(): Promise<void> {
  const db = await openCheckoutDatabase();
  try {
    await migrateLegacyCheckoutRecords(db);
  } finally {
    db.close();
  }
}

function checkoutRecord(scope: string, change?: (record: CheckoutRecord) => CheckoutRecord): Promise<CheckoutRecord> {
  return openCheckoutDatabase().then(async (db) => {
    try {
      await migrateLegacyCheckoutRecords(db);
      return await new Promise<CheckoutRecord>((resolve, reject) => {
        const tx = db.transaction(storeName, change ? "readwrite" : "readonly");
        const store = tx.objectStore(storeName);
        const request = store.get(scope);
        let record: CheckoutRecord = {};
        request.onsuccess = () => {
          record = sanitizeCheckoutRecord(request.result);
          if (!change) return;
          try {
            record = sanitizeCheckoutRecord(change(record));
            store.put(record, scope);
          } catch (error) {
            tx.abort();
            reject(error);
          }
        };
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => resolve(record);
        tx.onabort = () => reject(tx.error ?? new Error("Checkout storage update failed"));
        tx.onerror = () => reject(tx.error ?? new Error("Checkout storage update failed"));
      });
    } finally {
      db.close();
    }
  });
}

export const loadCheckoutRecord = (scope: string) => checkoutRecord(scope);

export function saveCheckoutKey(scope: string, identity: ReadingKey, requiresOrderLookup: boolean) {
  return checkoutRecord(scope, record => {
    if (record.order && record.order.publicKey !== identity.publicKey) {
      throw new Error("Complete order recovery before replacing the saved key");
    }
    return { ...record, identity, requiresOrderLookup };
  });
}

export function setCheckoutKeyLookup(scope: string, publicKey: string, requiresOrderLookup: boolean) {
  return checkoutRecord(scope, record => record.identity?.publicKey === publicKey
    ? { ...record, requiresOrderLookup } : record);
}

export function saveCheckoutOrder(scope: string, order: CheckoutOrder, replacement?: ReadingKey) {
  return checkoutRecord(scope, record => ({
    ...record,
    order: checkoutOrderForStorage(order),
    ...(replacement && record.identity ? { identity: replacement } : {}),
  }));
}
