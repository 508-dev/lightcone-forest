import type { Listing } from '@lightcone-forest/schema';

export interface CoreTarget {
  url: string;
  token: string;
  batchSize: number;
}

export interface IngestResult {
  accepted: number;
  updated: number;
  rejected: number;
  errors: Array<{ index: number; error: string }>;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export async function postBatch(core: CoreTarget, payload: unknown): Promise<IngestResult> {
  const res = await fetch(`${core.url}/api/v1/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${core.token}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ingest returned HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text) as IngestResult;
}

/**
 * Push items in batches of `batchSize`. The listings are attached to the final
 * batch, after all items have been ingested, so listing entries can resolve
 * their items.
 */
export async function deliver(
  core: CoreTarget,
  items: unknown[],
  listings: Listing[] = [],
): Promise<IngestResult[]> {
  const batches = chunk(items, core.batchSize);
  if (batches.length === 0 && listings.length === 0) return [];

  const results: IngestResult[] = [];
  const payloads: unknown[] = batches.map((batch) => ({ items: batch }));
  if (listings.length > 0) {
    if (payloads.length === 0) {
      // Cannot send listings alone (ingest requires at least one item); a real
      // run always has the story items, so this is a guard, not a normal path.
      throw new Error('cannot deliver listings without any items');
    }
    (payloads[payloads.length - 1] as { items: unknown[]; listings: Listing[] }).listings = listings;
  }

  for (const payload of payloads) {
    results.push(await postBatch(core, payload));
  }
  return results;
}
