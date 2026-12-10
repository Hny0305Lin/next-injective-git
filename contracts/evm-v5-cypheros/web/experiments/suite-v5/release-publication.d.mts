type ReleaseProfile = { chainId: number; directory: string };

export interface ReleaseRepositoryBinding {
  schema: 1;
  chainId: number;
  directory: string;
  repositoryId: string;
  repositoryOwner: string;
  repositoryName: string;
}

export function releaseRepositoryBinding(profile: ReleaseProfile, binding: unknown): ReleaseRepositoryBinding;
export function fixedReleaseMessage(profile: ReleaseProfile, resource: string, digest: string, binding: unknown): string;
