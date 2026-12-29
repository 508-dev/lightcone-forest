import { fetchHnFrontPage } from './front-page.ts';
import { pathToFileURL } from 'node:url';
import type { Listing } from '@lightcone-forest/schema';
import { sleep, fetchText, withRetry, mapWithConcurrency } from './fetch.ts';
import { parseFrontPage, type FrontPageStory } from './frontpage.ts';
import { fetchAlgoliaItem, fetchFirebaseItem } from './hn.ts';
import { mapStory } from './map.ts';
import { deliver, type CoreTarget } from './deliver.ts';

// HN's /front?day=YYYY-MM-DD uses the UTC calendar day (a post at 23:30 UTC on
// day D appears on day D's page). "Yesterday" is therefore the previous UTC day.
export function yesterdayUtc(now: Date = new Date()): string {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

interface Args {
  positional: string[];
  flags: Map<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        push(flags, arg.slice(2, eq), arg.slice(eq + 1));
      } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
        push(flags, arg.slice(2), argv[i + 1]!);
        i++;
      } else {
        push(flags, arg.slice(2), 'true');
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

function one(flags: Map<string, string[]>, key: string): string | undefined {
  return flags.get(key)?.[0];
}

interface RunOptions {
  day?: string;
  dryRun: boolean;
  page2: boolean;
  batchSize: number;
  concurrency: number;
  coreUrl: string;
  token?: string;
}

function readOptions(flags: Map<string, string[]>, env: NodeJS.ProcessEnv): RunOptions {
  return {
    day: one(flags, 'day'),
    dryRun: flags.has('dry-run'),
    page2: flags.has('page2'),
    batchSize: Number(one(flags, 'batch-size') ?? env.HN_BATCH_SIZE ?? 500),
    concurrency: Math.max(1, Math.min(4, Number(one(flags, 'concurrency') ?? env.HN_CONCURRENCY ?? 4))),
    coreUrl: env.HN_CORE_URL ?? 'http://127.0.0.1:47801',
    token: env.HN_SERVICE_TOKEN,
  };
}

async function runBridge(options: RunOptions): Promise<void> {
  const day = options.day ?? yesterdayUtc();
  const {items,listing,stories,perStory,counts} = await fetchHnFrontPage(day,{
    page2:options.page2,concurrency:options.concurrency,
    frontOrigin:process.env.HN_FRONT_ORIGIN,firebaseOrigin:process.env.HN_FIREBASE_ORIGIN,algoliaOrigin:process.env.HN_ALGOLIA_ORIGIN,
  });
  if (!counts.kept) throw new Error('No HN stories could be fetched');

  if (options.dryRun) {
    console.log(`dry run for ${day}: ${items.length} items, listing ${listing.key} (${listing.entries.length} entries)`);
    for (let i = 0; i < stories.length; i++) {
      const story = stories[i]!;
      const storyItem = perStory[i]![0]! as { title?: string; engagement?: { comments?: number } };
      // No titles in logs: dry-run output is counts and ids only.
      console.log(`  #${story.rank} ${story.id}  (${storyItem.engagement?.comments ?? 0} comments)`);
    }
    return;
  }

  if (options.token == null) {
    throw new Error('HN_SERVICE_TOKEN is required for a real run (set it, or use --dry-run)');
  }
  const core: CoreTarget = { url: options.coreUrl, token: options.token, batchSize: options.batchSize };
  const results = await deliver(core, items, [listing]);
  const total = results.reduce(
    (acc, r) => ({
      accepted: acc.accepted + r.accepted,
      updated: acc.updated + r.updated,
      rejected: acc.rejected + r.rejected,
    }),
    { accepted: 0, updated: 0, rejected: 0 },
  );
  console.log(
    `delivered ${items.length} items to ${options.coreUrl}: accepted=${total.accepted} updated=${total.updated} rejected=${total.rejected}`,
  );
}

function nextRunDelayMs(at: string, now: Date = new Date()): number {
  const [h, m] = at.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) {
    throw new Error(`invalid --at time: ${at} (expected HH:MM)`);
  }
  const next = new Date(now);
  next.setHours(h!, m!, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime() - now.getTime();
}

async function daemon(options: RunOptions, at: string): Promise<void> {
  console.log(`daemon: will run once a day at ${at} (server local time)`);
  for (;;) {
    const delay = nextRunDelayMs(at);
    console.log(`next run in ${Math.round(delay / 60_000)} minutes`);
    await sleep(delay);
    try {
      await runBridge(options);
    } catch {
      // Never log exception text: it can quote fetched URLs or response bodies.
      console.error('HN bridge run failed');
    }
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];
  const options = readOptions(flags, process.env);

  if (command === 'run') {
    await runBridge(options);
    return;
  }
  if (command === 'daemon') {
    await daemon(options, one(flags, 'at') ?? '00:00');
    return;
  }

  console.error(
    'usage:\n' +
      '  hn-bridge run [--day YYYY-MM-DD] [--dry-run] [--page2] [--batch-size N] [--concurrency N]\n' +
      '  hn-bridge daemon [--at HH:MM] [--dry-run]\n' +
      '\n' +
      'env: HN_CORE_URL (default http://127.0.0.1:47801), HN_SERVICE_TOKEN (required unless --dry-run)\n' +
      '     HN_BATCH_SIZE (default 500), HN_CONCURRENCY (1..4, default 4)\n' +
      '     The --day value is a UTC date (HN /front?day uses UTC).',
  );
  process.exitCode = 1;
}

const invokedPath = process.argv[1];
const isMain =
  typeof invokedPath === 'string' && import.meta.url === pathToFileURL(invokedPath).href;
if (isMain) {
  main().catch(() => {
    console.error('HN bridge failed');
    process.exit(1);
  });
}
