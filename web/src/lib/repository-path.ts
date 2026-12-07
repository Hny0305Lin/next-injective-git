export function repositoryPath(owner: string, name: string, search = ""): string {
  const suffix = search.startsWith("?") ? search : search ? "?" + search : "";
  return "/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name) + suffix;
}

export function suiteRepositorySearch(suiteVersion?: bigint | number, directory?: string): string {
  const search = new URLSearchParams();
  if (suiteVersion !== undefined) search.set("suite", String(suiteVersion));
  if (directory) search.set("directory", directory.toLowerCase());
  return search.size ? `?${search}` : "";
}

export function suiteRepositoryPath(owner: string, name: string, suiteVersion?: bigint | number, directory?: string): string {
  return repositoryPath(owner, name, suiteRepositorySearch(suiteVersion, directory));
}
