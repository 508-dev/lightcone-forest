/**
 * Visual comparison and accessibility gate for pull requests and local use.
 *
 * Builds the screenshot harness twice from temporary git worktrees under `var/` (the pull request's
 * base and head, or `--base <ref>` locally), compares every shot with the small PNG decoder in
 * `src/screenshots/png.ts`, writes a diff contact sheet, and applies the pure CI decision logic.
 * No committed reference images and no browser automation dependency.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { all, one, parseArgs } from '../src/args.ts';
import { decodePng, encodePng } from '../src/screenshots/png.ts';
import { loadAllowlist } from '../src/screenshots/allowlist.ts';
import { decideVisualCiWithLabels, type AccessibleProblem } from '../src/screenshots/decision.ts';
import {
  compareShotSets,
  renderDiffContactSheet,
  renderStepSummary,
  VISUAL_THRESHOLDS,
  type VisualShot,
} from '../src/screenshots/visual.ts';

const USAGE = `Usage: pnpm visual:diff --base <ref> [options]

  --base <ref>        Base revision (default merge-base with the PR base branch / given ref)
  --head <ref>        Head revision (default: HEAD)
  --out <dir>         Output directory (default: var/visual-diff/<run>)
  --widths <list>     Comma-separated viewport widths (default: 360,1280)
  --schemes <list>    Comma-separated color schemes: light,dark (default: light,dark)
  --today <YYYY-MM-DD> Fixed demo date (default: 2026-12-18)
  --labels <list>     Comma-separated pull request labels (visual-change accepts changed shots)
  --labels-json <json> JSON array of pull request labels (used by CI)
  --no-merge-base     Use --base as the exact base commit instead of its merge base with head
  --keep-worktrees    Do not remove the temporary base/head worktrees (debugging)
`;

function git(args: string[], cwd: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

function gitMaybe(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

function parseList(values: string[]): string[] {
  return values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
}

export function parseLabels(flags: Map<string, string[]>): string[] {
  const labels = parseList(all(flags, 'labels'));
  const json = one(flags, 'labels-json');
  if (json) {
    try {
      const parsed = JSON.parse(json) as unknown;
      if (Array.isArray(parsed)) {
        for (const label of parsed) if (typeof label === 'string' && label.trim()) labels.push(label.trim());
      }
    } catch {
      // Treat malformed label JSON as no labels rather than failing the run.
    }
  }
  return [...new Set(labels)];
}

const NODE_MODULE_DIRS = ['node_modules', 'apps/core/node_modules', 'packages/schema/node_modules', 'bridges/hn/node_modules'];

async function installOrLinkNodeModules(worktree: string, sha: string, root: string, outDir: string, label: string): Promise<void> {
  const currentLock = existsSync(join(root, 'pnpm-lock.yaml')) ? await readFile(join(root, 'pnpm-lock.yaml'), 'utf8') : '';
  const refLock = gitMaybe(['show', `${sha}:pnpm-lock.yaml`], root) ?? '';
  if (currentLock === refLock) {
    for (const rel of NODE_MODULE_DIRS) {
      const source = join(root, rel);
      const target = join(worktree, rel);
      if (existsSync(source) && !existsSync(target)) {
        await mkdir(dirname(target), { recursive: true });
        await symlink(source, target, 'dir');
      }
    }
    return;
  }
  // The two revisions pin different dependency trees: install this worktree from its own lockfile.
  const logPath = join(outDir, `${label}-install.log`);
  const args = ['install', '--frozen-lockfile', '--offline'];
  let result = await runProcess('pnpm', args, worktree, logPath);
  if (result.code !== 0 && process.env.CI) {
    result = await runProcess('pnpm', ['install', '--frozen-lockfile'], worktree, join(outDir, `${label}-install.log`));
  }
  if (result.code !== 0) throw new Error(`pnpm install failed in the ${label} worktree. See ${logPath}\n${result.tail}`);
}

function runProcess(command: string, args: string[], cwd: string, logPath: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; tail: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > 200_000) output = output.slice(-100_000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', reject);
    child.on('close', async (code) => {
      await writeFile(logPath, output).catch(() => {});
      resolvePromise({ code: code ?? 1, tail: output.split('\n').slice(-20).join('\n') });
    });
  });
}

function runCapture(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString('utf8')).slice(-200_000); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-20_000); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ code: code ?? 1, stdout, stderr }); });
  });
}

/** Read the pull request's current labels from the GitHub API just before deciding. */
function githubLabelsFetcher(root: string): (() => Promise<string[]>) | null {
  const repo = process.env.GITHUB_REPOSITORY?.trim();
  const prNumber = process.env.PR_NUMBER?.trim();
  if (!repo || !prNumber) return null;
  return async () => {
    const result = await runCapture('gh', ['api', `repos/${repo}/issues/${prNumber}/labels`, '--jq', '.[].name'], root);
    if (result.code !== 0) {
      throw new Error(`gh api failed with exit ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(-300)}` : ''}`);
    }
    return result.stdout.split(/\r?\n/).map((label) => label.trim()).filter(Boolean);
  };
}

async function removeWorktree(root: string, path: string): Promise<void> {
  try {
    git(['worktree', 'remove', '--force', path], root);
  } catch {
    await rm(path, { recursive: true, force: true });
    gitMaybe(['worktree', 'prune'], root);
  }
}

interface ManifestShot extends VisualShot {
  route: string;
  path: string;
  account: string;
  bytes: number;
  overflow: boolean | null;
  durationMs: number;
}

interface Manifest {
  shots: ManifestShot[];
  problems?: Array<{ page: string; state: string; scheme?: string; js?: boolean; issue: string }>;
  allowlistedProblems?: Array<{ page: string; state: string; scheme?: string; js?: boolean; issue: string }>;
}

async function main(): Promise<void> {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (flags.has('help') || flags.has('h') || positional.length) {
    if (flags.has('help') || flags.has('h')) {
      console.log(USAGE);
      return;
    }
  }
  const baseArg = one(flags, 'base');
  if (!baseArg) throw new Error(USAGE);
  const headArg = one(flags, 'head') ?? 'HEAD';
  const root = git(['rev-parse', '--show-toplevel'], process.cwd());
  const headSha = git(['rev-parse', '--verify', `${headArg}^{commit}`], root);
  const baseCommit = git(['rev-parse', '--verify', `${baseArg}^{commit}`], root);
  const baseSha = flags.has('no-merge-base') ? baseCommit : git(['merge-base', baseCommit, headSha], root);
  const headRef = headArg;
  const baseRef = baseArg;

  const widths = parseList(all(flags, 'widths')).length ? parseList(all(flags, 'widths')) : ['360', '1280'];
  const schemes = parseList(all(flags, 'schemes')).length ? parseList(all(flags, 'schemes')) : ['light', 'dark'];
  const today = one(flags, 'today') ?? '2026-12-18';
  const payloadLabels = parseLabels(flags);
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(root, one(flags, 'out') ?? join('var', 'visual-diff', runId));
  const varRoot = resolve(root, 'var') + sep;
  if (!outDir.startsWith(varRoot)) throw new Error('--out must be under var/.');
  const worktreeRoot = resolve(root, 'var', 'visual-diff', '.worktrees', runId);
  const baseWorktree = join(worktreeRoot, 'base');
  const headWorktree = join(worktreeRoot, 'head');
  const runName = 'visual-ci';

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await mkdir(worktreeRoot, { recursive: true });

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (!flags.has('keep-worktrees')) {
      await removeWorktree(root, baseWorktree);
      await removeWorktree(root, headWorktree);
      await rm(worktreeRoot, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    git(['worktree', 'add', '--detach', baseWorktree, baseSha], root);
    git(['worktree', 'add', '--detach', headWorktree, headSha], root);
    await installOrLinkNodeModules(baseWorktree, baseSha, root, outDir, 'base');
    await installOrLinkNodeModules(headWorktree, headSha, root, outDir, 'head');

    const screenshotArgs = [
      'apps/core/scripts/screenshots.ts',
      '--widths', widths.join(','),
      '--schemes', schemes.join(','),
      '--today', today,
      '--run', runName,
    ];
    const screenshotEnv: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
    delete screenshotEnv.LF_DB_NAME;
    delete screenshotEnv.LF_PUBLIC_BASE_URL;
    delete screenshotEnv.LF_BASE_URL;
    // Each run gets a throwaway scratch database and loopback port chosen by the harness.
    const runScreenshots = async (worktree: string, label: string): Promise<{ shotsDir: string; manifest: Manifest; log: string; code: number }> => {
      const logPath = join(outDir, `${label}-screenshots.log`);
      const args = [join(worktree, 'apps/core/scripts/screenshots.ts'), ...screenshotArgs.slice(1)];
      const result = await runProcess(process.execPath, args, worktree, logPath, screenshotEnv);
      const shotsDir = join(worktree, 'var', 'screenshots', runName);
      const manifestPath = join(shotsDir, 'manifest.json');
      if (!existsSync(manifestPath)) {
        throw new Error(`The ${label} screenshot build did not write a manifest. See ${logPath}\n${result.tail}`);
      }
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Manifest;
      return { shotsDir, manifest, log: logPath, code: result.code };
    };

    // Base then head, sequentially, with the same seed, browser, fonts, fixed demo date and TZ.
    const baseRun = await runScreenshots(baseWorktree, 'base');
    const headRun = await runScreenshots(headWorktree, 'head');
    if (!baseRun.manifest.shots.length || !headRun.manifest.shots.length) {
      throw new Error('One of the screenshot builds produced no shots.');
    }

    const loadImage = async (shot: VisualShot, side: 'base' | 'head') => {
      const dir = side === 'base' ? baseRun.shotsDir : headRun.shotsDir;
      try {
        return decodePng(await readFile(join(dir, shot.file)));
      } catch (error) {
        throw new Error(`Could not decode ${side} screenshot ${shot.file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const comparison = await compareShotSets(baseRun.manifest.shots, headRun.manifest.shots, loadImage, VISUAL_THRESHOLDS);

    // Copy only the images the contact sheet shows, plus highlighted diffs.
    for (const { shot, diff } of comparison.changed) {
      await mkdir(join(outDir, 'changed', 'base'), { recursive: true });
      await mkdir(join(outDir, 'changed', 'head'), { recursive: true });
      await mkdir(join(outDir, 'changed', 'diff'), { recursive: true });
      await copyFile(join(baseRun.shotsDir, shot.file), join(outDir, 'changed', 'base', shot.file));
      await copyFile(join(headRun.shotsDir, shot.file), join(outDir, 'changed', 'head', shot.file));
      if (diff.highlight) {
        const png = encodePng(diff.highlight.width, diff.highlight.height, diff.highlight.rgba);
        await writeFile(join(outDir, 'changed', 'diff', shot.file), png);
      }
    }
    if (comparison.added.length) await mkdir(join(outDir, 'added'), { recursive: true });
    for (const shot of comparison.added) {
      await copyFile(join(headRun.shotsDir, shot.file), join(outDir, 'added', shot.file));
    }
    if (comparison.removed.length) await mkdir(join(outDir, 'removed'), { recursive: true });
    for (const shot of comparison.removed) {
      await copyFile(join(baseRun.shotsDir, shot.file), join(outDir, 'removed', shot.file));
    }

    const allowlist = loadAllowlist(join(headWorktree, 'apps/core/src/screenshots/a11y-allowlist.json'));
    const headProblems = [
      ...(headRun.manifest.problems ?? []),
      ...(headRun.manifest.allowlistedProblems ?? []),
    ] as AccessibleProblem[];
    const labelResult = await decideVisualCiWithLabels({
      changed: comparison.changed.map(({ shot }) => ({ file: shot.file })),
      added: comparison.added,
      removed: comparison.removed,
      payloadLabels,
      fetchLabels: githubLabelsFetcher(root),
      accessibilityProblems: headProblems,
      allowlist,
    });
    const decision = labelResult.decision;
    const a11y = {
      blocking: decision.blockingA11y,
      allowlisted: decision.allowlistedA11y,
    };
    const meta = { base: baseRef, head: headRef, baseSha, headSha };
    const html = renderDiffContactSheet(comparison, decision, a11y, meta);
    await writeFile(join(outDir, 'index.html'), html);
    const summary = renderStepSummary(comparison, decision, meta, {
      source: labelResult.labelSource,
      warning: labelResult.labelWarning,
    });
    await writeFile(join(outDir, 'summary.md'), summary);
    const resultJson = {
      base: baseRef, head: headRef, baseSha, headSha,
      thresholds: comparison.thresholds,
      compared: comparison.compared,
      unchanged: comparison.unchanged,
      nearMisses: comparison.nearMisses,
      maxChannelDelta: comparison.maxChannelDelta,
      maxChannelDeltaShot: comparison.maxChannelDeltaShot,
      maxChangedRatio: comparison.maxChangedRatio,
      maxChangedRatioShot: comparison.maxChangedRatioShot,
      changed: comparison.changed.map(({ shot, diff }) => ({
        file: shot.file, page: shot.page, state: shot.state, width: shot.width, scheme: shot.scheme, js: shot.js,
        reason: diff.reason, changedPixels: diff.changedPixels, changedRatio: diff.changedRatio, maxChannelDelta: diff.maxChannelDelta,
      })),
      added: comparison.added.map(({ file }) => file),
      removed: comparison.removed.map(({ file }) => file),
      labels: labelResult.labels,
      payloadLabels,
      labelSource: labelResult.labelSource,
      labelWarning: labelResult.labelWarning,
      decision: {
        ok: decision.ok,
        labelAccepted: decision.labelAccepted,
        blockingChanged: decision.blockingChanged,
        blockingA11y: decision.blockingA11y,
        allowlistedA11yCount: decision.allowlistedA11y.length,
        reasons: decision.reasons,
      },
      durationsMs: { base: baseScreenshotDuration(baseRun.log), head: baseScreenshotDuration(headRun.log) },
    };
    await writeFile(join(outDir, 'diff.json'), JSON.stringify(resultJson, null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
    console.log(summary);
    console.log(`Contact sheet: ${join(outDir, 'index.html')}`);
    if (!decision.ok) process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

function baseScreenshotDuration(logPath: string): number | null {
  try {
    const text = readFileSync(logPath, 'utf8');
    const matches = [...text.matchAll(/"durationMs":\s*(\d+)/g)];
    const last = matches.at(-1);
    return last ? Number(last[1]) : null;
  } catch {
    return null;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = process.exitCode || 1;
  });
}
