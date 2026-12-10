import type { ReleaseSigner } from './release-checkout.mjs';

export function connectedReleaseSigner(
  profile: { chainId: number },
  provider: { request(args: { method: string; params?: unknown[] }): Promise<unknown> },
  address: string,
  check?: () => void,
): Promise<ReleaseSigner>;
