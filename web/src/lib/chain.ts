export * from "./profile";
export * from "./errors";
export * from "./registry";
export * from "./modules";
export * from "./activity";
export { ensureWalletChain, walletChainId, verifySuite, clearSuiteCache, onVerificationEvent, type SuiteBinding } from "./transport";
export type { Eip1193 } from "./transport";
export { timeAgo } from "./utils";

export function formatInj(amount: string, denom: string): string {
  if (denom !== "inj") return `${amount} ${denom}`;
  const value = amount.padStart(19, "0");
  const whole = value.slice(0, -18);
  const fraction = value.slice(-18).replace(/0+$/, "").slice(0, 6);
  return fraction ? `${whole}.${fraction} INJ` : `${whole} INJ`;
}

export function formatFunds(funds: string): string {
  const match = /^(\d+)inj$/.exec(funds);
  return match ? formatInj(match[1], "inj") : funds;
}
