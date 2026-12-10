import type { CheckoutOrder, ReadingKey } from "../../../contracts/evm-v5-cypheros/web/experiments/suite-v5/release-checkout.mjs";

export interface CheckoutRecord {
  identity?: ReadingKey;
  order?: CheckoutOrder;
  requiresOrderLookup?: boolean;
}

const storeName = "checkouts";

function checkoutRecord(scope: string, change?: (record: CheckoutRecord) => CheckoutRecord) {
  return new Promise<CheckoutRecord>((resolve, reject) => {
    const open = indexedDB.open("igit-suite-v5", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(storeName);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("Checkout storage is blocked"));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(storeName, change ? "readwrite" : "readonly");
      const store = tx.objectStore(storeName);
      const request = store.get(scope);
      let record: CheckoutRecord = {};
      request.onsuccess = () => {
        record = request.result ?? {};
        if (change) {
          try {
            record = change(record);
            store.put(record, scope);
          } catch (error) {
            tx.abort();
            reject(error);
          }
        }
      };
      tx.oncomplete = () => { db.close(); resolve(record); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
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
    order,
    ...(replacement && record.identity ? { identity: replacement } : {}),
  }));
}
