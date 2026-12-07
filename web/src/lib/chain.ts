import { formatEther } from "viem";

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
  return `${formatEther(BigInt(amount))} INJ`;
}

export function formatFunds(funds: string): string {
  const match = /^(\d+)inj$/.exec(funds);
  return match ? formatInj(match[1], "inj") : funds;
}
