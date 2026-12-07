import { recoverMessageAddress } from 'viem';
import { paymentAsset, validAtomicAmount } from './cypheros.mjs';
import { hash } from './reader.mjs';

export const sponsorAction = /^sponsor-order\/(\d{1,78})$/;

export function sponsorshipTerms(profile, terms) {
  const { resource, repository, amount, issuer } = terms;
  const { currency, network, pool, asset, assetDecimals, poolDecimals } = paymentAsset(terms);
  if (!/^[0-9a-f]{32}$/.test(resource) || typeof repository !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(repository) || !validAtomicAmount(amount) ||
      !/^0x[0-9a-f]{40}$/.test(issuer) || currency !== 'pUSDC' || profile.chainId !== Number(network)) {
    throw new Error('Invalid private sponsorship terms');
  }
  return JSON.stringify(['igit-v5-private-sponsorship', 1, profile.origin, profile.version, profile.directory,
    profile.publisher, resource, repository, network, currency, pool, asset, assetDecimals, poolDecimals, amount, issuer]);
}

export async function verifySponsorship(profile, terms) {
  const message = sponsorshipTerms(profile, terms);
  if (terms.digest !== await hash(new TextEncoder().encode(message)) ||
      (await recoverMessageAddress({ message, signature: terms.signature })).toLowerCase() !== profile.publisher) {
    throw new Error('Invalid private sponsorship publication signature');
  }
}
