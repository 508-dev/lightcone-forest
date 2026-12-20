import { resolve } from 'node:path';
import { checkPacks, formatPackCheck } from '../src/packs/check.ts';

export async function main(): Promise<void> {
  const results = await checkPacks();
  console.log(formatPackCheck(results));
  if (results.some(pack => pack.feeds.some(feed => !feed.ok))) process.exitCode = 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
