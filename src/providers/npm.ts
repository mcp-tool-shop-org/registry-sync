import { fetchNpm } from '../fetch.js';
import type { NpmPackageInfo } from '../types.js';

interface NpmLatestResponse {
  name: string;
  version?: string;
  modified?: string;
}

/**
 * Get npm package metadata (latest version + last publish date).
 * Fetches the compact `/latest` endpoint instead of the full packument.
 * Returns null if package doesn't exist on npmjs.
 */
export async function getNpmPackageInfo(
  packageName: string,
): Promise<NpmPackageInfo | null> {
  const encoded = encodeURIComponent(packageName);
  const url = `https://registry.npmjs.org/${encoded}/latest`;

  const data = await fetchNpm<NpmLatestResponse>(url);
  if (!data || !data.version) return null;

  return {
    name: data.name,
    latestVersion: data.version,
    lastPublished: data.modified || '',
  };
}
