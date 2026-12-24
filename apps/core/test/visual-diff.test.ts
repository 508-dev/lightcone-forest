import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePng, encodePng, type DecodedPng } from '../src/screenshots/png.ts';
import { compareImages, compareShotSets, renderStepSummary, VISUAL_THRESHOLDS, type VisualShot } from '../src/screenshots/visual.ts';
import { decideVisualCi, filterAllowlisted } from '../src/screenshots/decision.ts';
import { loadAllowlist } from '../src/screenshots/allowlist.ts';

function solid(width: number, height: number, r: number, g: number, b: number, a = 255): DecodedPng {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  }
  return { width, height, rgba };
}

function shot(file: string, overrides: Partial<VisualShot> = {}): VisualShot {
  return {
    file,
    page: file.split('--')[0] ?? 'page',
    state: file.split('--')[1] ?? 'state',
    label: file,
    width: 360,
    scheme: 'light',
    js: true,
    ...overrides,
  };
}

describe('PNG codec', () => {
  it('round-trips RGB pixels through encodePng and decodePng', () => {
    const image = solid(5, 4, 10, 20, 30);
    image.rgba[3] = 128;
    image.rgba[4 * 4 * 3 + 2] = 200;
    const decoded = decodePng(encodePng(image.width, image.height, image.rgba));
    assert.equal(decoded.width, 5);
    assert.equal(decoded.height, 4);
    assert.deepEqual(decoded.rgba, image.rgba);
  });
});

describe('visual image comparison', () => {
  it('identical images pass', () => {
    const image = solid(80, 60, 250, 248, 240);
    const result = compareImages(image, solid(80, 60, 250, 248, 240));
    assert.equal(result.changed, false);
    assert.equal(result.reason, 'none');
    assert.equal(result.changedPixels, 0);
    assert.equal(result.changedRatio, 0);
    assert.equal(result.highlight, null);
  });

  it('small noise below the channel and ratio thresholds passes', () => {
    const base = solid(100, 100, 200, 200, 200);
    const head = solid(100, 100, 200, 200, 200);
    // Within the per-channel tolerance: ignored even though every pixel differs slightly.
    for (let i = 0; i < head.rgba.length; i += 4) head.rgba[i] = 202;
    const withinChannel = compareImages(base, head);
    assert.equal(withinChannel.changed, false);
    assert.equal(withinChannel.maxChannelDelta, 2);
    assert.equal(withinChannel.changedPixels, 0);

    // One pixel beyond the channel tolerance, at exactly maxChangedRatio: still below the fail threshold.
    const noise = solid(100, 100, 200, 200, 200);
    noise.rgba[0] = 255;
    const withinRatio = compareImages(base, noise);
    assert.equal(withinRatio.changedPixels, 1);
    assert.ok(withinRatio.changedRatio <= VISUAL_THRESHOLDS.maxChangedRatio);
    assert.equal(withinRatio.changed, false);
  });

  it('a real change fails and produces a highlighted diff', () => {
    const base = solid(100, 100, 255, 255, 255);
    const head = solid(100, 100, 255, 255, 255);
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 30; x++) {
        const i = (y * 100 + x) * 4;
        head.rgba[i] = 0;
        head.rgba[i + 1] = 0;
        head.rgba[i + 2] = 0;
      }
    }
    const result = compareImages(base, head);
    assert.equal(result.changed, true);
    assert.equal(result.reason, 'pixels');
    assert.equal(result.changedPixels, 400);
    assert.ok(result.changedRatio > VISUAL_THRESHOLDS.maxChangedRatio);
    assert.ok(result.highlight);
    assert.equal(result.highlight!.width, 100);
    assert.equal(result.highlight!.height, 100);
  });

  it('a size change fails even when both images are otherwise blank', () => {
    const result = compareImages(solid(100, 100, 255, 255, 255), solid(120, 100, 255, 255, 255));
    assert.equal(result.changed, true);
    assert.equal(result.reason, 'size');
    assert.equal(result.changedRatio, 1);
    assert.equal(result.highlight, null);
  });
});

describe('visual shot-set comparison and CI decision', () => {
  it('reports new and removed shots without failing', async () => {
    const baseShots = [shot('today--done--360--light.png'), shot('old--gone--360--light.png')];
    const headShots = [shot('today--done--360--light.png'), shot('new--page--360--light.png')];
    const images = new Map<string, DecodedPng>([
      ['today--done--360--light.png', solid(20, 20, 10, 10, 10)],
      ['old--gone--360--light.png', solid(20, 20, 10, 10, 10)],
      ['new--page--360--light.png', solid(20, 20, 10, 10, 10)],
    ]);
    const comparison = await compareShotSets(baseShots, headShots, async (s) => {
      const image = images.get(s.file);
      if (!image) throw new Error(`missing ${s.file}`);
      return image;
    });
    assert.equal(comparison.compared, 1);
    assert.equal(comparison.changed.length, 0);
    assert.equal(comparison.unchanged, 1);
    assert.deepEqual(comparison.added.map((s) => s.file), ['new--page--360--light.png']);
    assert.deepEqual(comparison.removed.map((s) => s.file), ['old--gone--360--light.png']);

    const decision = decideVisualCi({
      changed: [],
      added: comparison.added,
      removed: comparison.removed,
      labels: [],
      accessibilityProblems: [],
    });
    assert.equal(decision.ok, true);
    assert.deepEqual(decision.blockingChanged, []);
    assert.deepEqual(decision.addedFiles, ['new--page--360--light.png']);
    assert.deepEqual(decision.removedFiles, ['old--gone--360--light.png']);
  });

  it('records the maximum channel delta and changed-pixel ratio across the run for the summary', async () => {
    const base = solid(100, 100, 200, 200, 200);
    const head = solid(100, 100, 200, 200, 200);
    // One pixel changes by 50, which is exactly the changed-pixel ratio threshold (1 / 10000).
    head.rgba[0] = 250;
    const shots = [shot('today--done--360--light.png')];
    const comparison = await compareShotSets(shots, shots, async (_shot, side) => side === 'base' ? base : head);
    assert.equal(comparison.changed.length, 0);
    assert.equal(comparison.maxChannelDelta, 50);
    assert.equal(comparison.maxChannelDeltaShot, 'today--done--360--light.png');
    assert.equal(comparison.maxChangedRatio, 0.0001);
    assert.equal(comparison.maxChangedRatioShot, 'today--done--360--light.png');
    const decision = decideVisualCi({ changed: [], added: [], removed: [], labels: [], accessibilityProblems: [] });
    const summary = renderStepSummary(comparison, decision, {
      base: 'origin/main', head: 'HEAD',
      baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    });
    assert.match(summary, /Raw noise: max channel Δ \*\*50\*\*/);
    assert.match(summary, /max changed-pixel ratio \*\*0\.000100\*\*/);
  });

  it('fails changed shots without the visual-change label and passes with it', () => {
    const input = {
      changed: [{ file: 'edition--default--360--light.png' }],
      added: [],
      removed: [],
      labels: [] as string[],
      accessibilityProblems: [],
    };
    const withoutLabel = decideVisualCi(input);
    assert.equal(withoutLabel.ok, false);
    assert.deepEqual(withoutLabel.blockingChanged, ['edition--default--360--light.png']);
    assert.match(withoutLabel.reasons.join(' '), /visual-change/);

    const withLabel = decideVisualCi({ ...input, labels: ['visual-change'] });
    assert.equal(withLabel.ok, true);
    assert.equal(withLabel.labelAccepted, true);
    assert.deepEqual(withLabel.blockingChanged, []);
  });

  it('fails accessibility problems even with the label, and applies the allowlist', () => {
    const problem = { page: 'today', state: 'done', scheme: 'light', js: true, issue: 'image missing alt: img 10x10' };
    const changed = [{ file: 'edition--default--360--light.png' }];
    const withLabelOnly = decideVisualCi({
      changed,
      added: [],
      removed: [],
      labels: ['visual-change'],
      accessibilityProblems: [problem],
    });
    assert.equal(withLabelOnly.ok, false);
    assert.deepEqual(withLabelOnly.blockingA11y, [problem]);

    const allowlist = [{ page: 'today', state: 'done', issue: problem.issue, reason: 'Known decorative image in the fixture.' }];
    const allowed = decideVisualCi({
      changed,
      added: [],
      removed: [],
      labels: ['visual-change'],
      accessibilityProblems: [problem],
      allowlist,
    });
    assert.equal(allowed.ok, true);
    assert.deepEqual(allowed.blockingA11y, []);
    assert.equal(allowed.allowlistedA11y.length, 1);

    const otherState = decideVisualCi({
      changed: [],
      added: [],
      removed: [],
      labels: ['visual-change'],
      accessibilityProblems: [{ ...problem, state: 'never-run' }],
      allowlist,
    });
    assert.equal(otherState.ok, false, 'allowlist entries match their exact page and state');
  });

  it('filters allowlisted entries by exact page, state and issue', () => {
    const problem = { page: 'today', state: 'done', issue: 'link or button has no discernible text: a 10x10' };
    const allowlist = [{ page: 'today', state: 'done', issue: problem.issue, reason: 'Known exception.' }];
    const filtered = filterAllowlisted([problem, { ...problem, issue: 'another issue' }], allowlist);
    assert.deepEqual(filtered.allowlisted, [problem]);
    assert.equal(filtered.blocking.length, 1);
  });

  it('validates the committed accessibility allowlist and requires a reason on every entry', async () => {
    assert.deepEqual(loadAllowlist(), []);
    const dir = await mkdtemp(join(tmpdir(), 'lf-a11y-allowlist-'));
    const good = join(dir, 'good.json');
    await writeFile(good, JSON.stringify([{ page: 'today', state: 'done', issue: 'x', reason: 'Known exception.' }]));
    assert.equal(loadAllowlist(good).length, 1);
    const bad = join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify([{ page: 'today', state: 'done', issue: 'x', reason: '  ' }]));
    assert.throws(() => loadAllowlist(bad), /reason/);
  });
});
