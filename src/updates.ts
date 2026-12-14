const releaseUrl = 'https://api.github.com/repos/fazanis/ssh-Desk/releases/latest';

export async function checkRelease(installed: string): Promise<string | null> {
  const response = await fetch(releaseUrl, { signal: AbortSignal.timeout(12000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Не удалось проверить обновления GitHub (' + response.status + ')');
  const release = await response.json() as { tag_name?: string; draft?: boolean; prerelease?: boolean };
  const current = installed.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  const available = release.tag_name?.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!current || !available || release.draft || release.prerelease) return null;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(available[index]) - Number(current[index]);
    if (difference) return difference > 0 ? available.slice(1).join('.') : null;
  }
  return current[4] ? available.slice(1).join('.') : null;
}
