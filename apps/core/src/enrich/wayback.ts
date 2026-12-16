import { fetchGuarded, type SsrfDeps } from './ssrf.ts';

/**
 * Internet Archive (Wayback Machine) fallback for articles the live fetch
 * cannot reach. The availability API is asked for the closest snapshot; the
 * snapshot itself is then fetched through the same SSRF guard and pinned agent
 * as the live fetch, at concurrency 1 (the worker runs enrichment tasks with
 * concurrency 1).
 */

export interface Snapshot {
  url: string;
  timestamp: string;
}

export type WaybackResult =
  | { recovered: true; html: string; snapshotUrl: string; timestamp: string }
  | { recovered: false; reason: 'no-snapshot' }
  | { recovered: false; reason: 'error'; message: string };

interface AvailabilityResponse {
  archived_snapshots?: {
    closest?: {
      available?: boolean;
      url?: string;
      timestamp?: string;
    };
  };
}

/** Ask the availability API for the closest snapshot, or null when there is
 * none. Throws on transport/HTTP errors (so the caller can treat them as
 * transient). */
export async function closestSnapshot(
  articleUrl: string,
  deps: SsrfDeps = {},
): Promise<Snapshot | null> {
  const api = `https://archive.org/wayback/available?url=${encodeURIComponent(articleUrl)}`;
  const { body } = await fetchGuarded(api, deps);
  let parsed: AvailabilityResponse;
  try {
    parsed = JSON.parse(body) as AvailabilityResponse;
  } catch {
    return null;
  }
  const closest = parsed.archived_snapshots?.closest;
  if (!closest?.available || typeof closest.url !== 'string' || typeof closest.timestamp !== 'string') {
    return null;
  }
  return { url: closest.url, timestamp: closest.timestamp };
}

/** Fetch a snapshot's HTML through the SSRF guard. */
export async function fetchSnapshotHtml(snapshot: Snapshot, deps: SsrfDeps = {}): Promise<string> {
  const { body } = await fetchGuarded(snapshot.url, deps);
  return body;
}

/** Recover an article from the Wayback Machine, if a snapshot exists. */
export async function recoverViaWayback(articleUrl: string, deps: SsrfDeps = {}): Promise<WaybackResult> {
  let snapshot: Snapshot | null;
  try {
    snapshot = await closestSnapshot(articleUrl, deps);
  } catch (error) {
    return { recovered: false, reason: 'error', message: error instanceof Error ? error.message : String(error) };
  }
  if (!snapshot) return { recovered: false, reason: 'no-snapshot' };
  try {
    const html = await fetchSnapshotHtml(snapshot, deps);
    return { recovered: true, html, snapshotUrl: snapshot.url, timestamp: snapshot.timestamp };
  } catch (error) {
    return { recovered: false, reason: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}
