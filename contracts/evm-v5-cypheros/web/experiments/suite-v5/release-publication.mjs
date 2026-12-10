export function releaseRepositoryBinding(profile, binding) {
  if (binding?.schema !== 1 || binding.chainId !== profile.chainId ||
      binding.directory !== profile.directory ||
      !/^0x[0-9a-f]{64}$/.test(binding.repositoryId ?? '') ||
      !/^0x[0-9a-f]{40}$/.test(binding.repositoryOwner ?? '') ||
      typeof binding.repositoryName !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(binding.repositoryName)) {
    throw new Error('Invalid fixed Release repository binding');
  }
  const { schema, chainId, directory, repositoryId, repositoryOwner, repositoryName } = binding;
  return { schema, chainId, directory, repositoryId, repositoryOwner, repositoryName };
}

export function fixedReleaseMessage(profile, resource, digest, binding) {
  return ['igit Suite v5 fixed Release publication', resource, digest,
    JSON.stringify(releaseRepositoryBinding(profile, binding))].join('\n');
}
