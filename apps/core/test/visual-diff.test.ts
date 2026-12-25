import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePng, encodePng, type DecodedPng, type PngFilter } from '../src/screenshots/png.ts';
import { compareImages, compareShotSets, renderStepSummary, VISUAL_THRESHOLDS, type VisualShot } from '../src/screenshots/visual.ts';
import { decideVisualCi, decideVisualCiWithLabels, filterAllowlisted, resolveLabels } from '../src/screenshots/decision.ts';
import { loadAllowlist } from '../src/screenshots/allowlist.ts';
import { parseLabels } from '../scripts/visual-diff.ts';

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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Build a synthetic PNG of any supported colour type and row filter for the decoder matrix. */
function matrixPng(width: number, height: number, colorType: 0 | 2 | 4 | 6, filter: PngFilter, bitDepth = 8, interlace = 0): { png: Buffer; expected: Uint8Array } {
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const source = (x: number, y: number, channel: number) =>
    colorType === 0 ? (x * 17 + y * 29 + 5) & 0xff
      : colorType === 2 ? [(x * 17 + y * 29 + 5) & 0xff, (x * 11 + y * 7 + 90) & 0xff, (x * 3 + y * 43 + 180) & 0xff][channel]!
        : colorType === 4 ? [((x + y) * 23) & 0xff, 200 + ((x * 3 + y * 5) % 56)][channel]!
          : [[(x * 17 + y * 29 + 5) & 0xff, (x * 11 + y * 7 + 90) & 0xff, (x * 3 + y * 43 + 180) & 0xff, 200 + ((x * 3 + y * 5) % 56)][channel]!][0]!;
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  const expected = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  const paeth = (left: number, up: number, upLeft: number) => {
    const p = left + up - upLeft;
    const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - upLeft);
    return pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
  };
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(stride);
    for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) row[x * channels + c] = source(x, y, c);
    const out = y * (stride + 1);
    raw[out] = filter;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels]! : 0;
      const up = previous[x]!;
      const upLeft = x >= channels ? previous[x - channels]! : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
      raw[out + 1 + x] = (row[x]! - predictor) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const i = x * channels;
      if (channels === 4) { expected.set(row.subarray(i, i + 4), o); }
      else if (channels === 3) { expected.set([row[i]!, row[i + 1]!, row[i + 2]!, 255], o); }
      else if (channels === 1) { expected.set([row[i]!, row[i]!, row[i]!, 255], o); }
      else { expected.set([row[i]!, row[i]!, row[i]!, row[i + 1]!], o); }
    }
    previous = row;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth; ihdr[9] = colorType; ihdr[12] = interlace;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())]);
  return { png, expected };
}

describe('PNG codec', () => {
  it('round-trips RGBA pixels with every row filter type', () => {
    const image = solid(7, 6, 10, 20, 30);
    for (let i = 0; i < image.rgba.length; i += 4) {
      image.rgba[i] = (i * 3) & 0xff;
      image.rgba[i + 1] = (i * 7) & 0xff;
      image.rgba[i + 2] = (i * 11) & 0xff;
      image.rgba[i + 3] = 128 + (i % 127);
    }
    for (const filter of [0, 1, 2, 3, 4] as const) {
      const decoded = decodePng(encodePng(image.width, image.height, image.rgba, filter));
      assert.equal(decoded.width, 7, `filter ${filter}`);
      assert.equal(decoded.height, 6, `filter ${filter}`);
      assert.deepEqual(decoded.rgba, image.rgba, `filter ${filter}`);
    }
  });

  it('decodes colour types 0, 2, 4 and 6 with filters 0–4', () => {
    for (const colorType of [0, 2, 4, 6] as const) {
      for (const filter of [0, 1, 2, 3, 4] as const) {
        const { png, expected } = matrixPng(9, 7, colorType, filter);
        const decoded = decodePng(png);
        assert.equal(decoded.width, 9);
        assert.equal(decoded.height, 7);
        assert.deepEqual(decoded.rgba, expected, `colour ${colorType}, filter ${filter}`);
      }
    }
  });

  it('rejects 16-bit, palette, interlaced and truncated PNG files clearly', () => {
    assert.throws(() => decodePng(matrixPng(2, 2, 6, 0, 16).png), /bit depth 16/);
    assert.throws(() => decodePng(matrixPng(2, 2, 6, 0, 8, 1).png), /Interlaced/);
    const palette = Buffer.alloc(13); palette.writeUInt32BE(2, 0); palette.writeUInt32BE(2, 4); palette[8] = 8; palette[9] = 3;
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.throws(() => decodePng(Buffer.concat([sig, chunk('IHDR', palette), chunk('IEND', new Uint8Array())])), /colour type 3/);
    const valid = encodePng(4, 4, solid(4, 4, 1, 2, 3).rgba);
    assert.throws(() => decodePng(valid.subarray(0, valid.length - 8)), /Truncated|missing/);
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

  it('applies the channel tolerance boundary and counts alpha-only changes', () => {
    assert.equal(VISUAL_THRESHOLDS.channelTolerance, 2);
    assert.equal(VISUAL_THRESHOLDS.maxChangedPixels, 16);
    const base = solid(100, 100, 200, 200, 200);
    const exactlyTolerance = solid(100, 100, 202, 200, 200);
    const overTolerance = solid(100, 100, 203, 200, 200);
    const atBoundary = compareImages(base, exactlyTolerance);
    assert.equal(atBoundary.changedPixels, 0, 'delta equal to the tolerance is ignored');
    assert.equal(atBoundary.maxChannelDelta, 2);
    assert.equal(atBoundary.changed, false);
    const over = compareImages(base, overTolerance);
    assert.equal(over.changedPixels, 10000);
    assert.equal(over.maxChannelDelta, 3);
    assert.equal(over.changed, true);

    const alphaBase = solid(10, 10, 10, 10, 10);
    const alphaHead = solid(10, 10, 10, 10, 10);
    for (let i = 0; i < 20; i++) alphaHead.rgba[i * 4 + 3] = 250;
    const alpha = compareImages(alphaBase, alphaHead);
    assert.equal(alpha.changedPixels, 20, 'alpha-only changes count');
    assert.equal(alpha.maxChannelDelta, 5);
    assert.equal(alpha.changed, true);
  });

  it('small noise below the channel and pixel thresholds passes', () => {
    const base = solid(100, 100, 200, 200, 200);
    const head = solid(100, 100, 202, 200, 200);
    // Within the per-channel tolerance: ignored even though every pixel differs.
    const withinChannel = compareImages(base, head);
    assert.equal(withinChannel.changed, false);
    assert.equal(withinChannel.maxChannelDelta, 2);
    assert.equal(withinChannel.changedPixels, 0);

    // Up to maxChangedPixels changed pixels still pass; one more fails.
    const noise = solid(100, 100, 200, 200, 200);
    for (let p = 0; p < VISUAL_THRESHOLDS.maxChangedPixels; p++) noise.rgba[p * 4] = 255;
    const atCap = compareImages(base, noise);
    assert.equal(atCap.changedPixels, 16);
    assert.equal(atCap.changed, false);
    noise.rgba[16 * 4] = 255;
    const pastCap = compareImages(base, noise);
    assert.equal(pastCap.changedPixels, 17);
    assert.equal(pastCap.changed, true);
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
    assert.ok(result.highlight);
    assert.equal(result.highlight!.width, 100);
    assert.equal(result.highlight!.height, 100);
  });

  it('flags a 4-level tint, a footer-sized colour change and a 1 px rule on a tall page', () => {
    // A background darkened by 4 levels per channel: previously hidden by the ±8 tolerance.
    const tinted = compareImages(solid(360, 400, 244, 239, 226), solid(360, 400, 240, 235, 222));
    assert.equal(tinted.changed, true);
    assert.equal(tinted.maxChannelDelta, 4);

    // A footer sentence colour change of roughly 661–1394 pixels.
    const footerBase = solid(400, 400, 248, 243, 230);
    const footerHead = solid(400, 400, 248, 243, 230);
    for (let y = 300; y < 323; y++) for (let x = 20; x < 50; x++) {
      const i = (y * 400 + x) * 4;
      footerHead.rgba[i] = 80; footerHead.rgba[i + 1] = 80; footerHead.rgba[i + 2] = 80;
    }
    const footer = compareImages(footerBase, footerHead);
    assert.equal(footer.changedPixels, 690);
    assert.equal(footer.changed, true);

    // A 1 px rule (328 changed pixels) on a tall page: an absolute cap catches it where a ratio did not.
    const ruleBase = solid(360, 12000, 248, 243, 230);
    const ruleHead = solid(360, 12000, 248, 243, 230);
    for (let x = 16; x < 344; x++) {
      const i = (500 * 360 + x) * 4;
      ruleHead.rgba[i] = 29; ruleHead.rgba[i + 1] = 26; ruleHead.rgba[i + 2] = 21;
    }
    const rule = compareImages(ruleBase, ruleHead);
    assert.equal(rule.changedPixels, 328);
    assert.equal(rule.changed, true);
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

  it('records raw noise from non-failing shots and lists near misses in the summary', async () => {
    const baseNoise = solid(100, 100, 200, 200, 200);
    const headNoise = solid(100, 100, 200, 200, 200);
    headNoise.rgba[0] = 250; // one changed pixel: a near miss
    const baseChanged = solid(100, 100, 200, 200, 200);
    const headChanged = solid(100, 100, 200, 200, 200);
    for (let i = 0; i < 20; i++) headChanged.rgba[i * 4] = 0; // 20 changed pixels: fails
    const sizeBase = solid(100, 100, 10, 10, 10);
    const sizeHead = solid(101, 100, 10, 10, 10);
    const shots = [
      shot('today--done--360--light.png'),
      shot('today--failed--360--light.png'),
      shot('edition--default--360--light.png'),
    ];
    const images: Record<string, { base: DecodedPng; head: DecodedPng }> = {
      'today--done--360--light.png': { base: baseNoise, head: headNoise },
      'today--failed--360--light.png': { base: baseChanged, head: headChanged },
      'edition--default--360--light.png': { base: sizeBase, head: sizeHead },
    };
    const comparison = await compareShotSets(shots, shots, async (s, side) => images[s.file]![side]);
    assert.equal(comparison.changed.length, 2);
    assert.deepEqual(comparison.nearMisses.map((miss) => miss.file), ['today--done--360--light.png']);
    assert.equal(comparison.maxChannelDelta, 50, 'failing and size-changed shots are not raw noise');
    assert.equal(comparison.maxChannelDeltaShot, 'today--done--360--light.png');
    assert.equal(comparison.maxChangedRatio, 0.0001);
    assert.equal(comparison.maxChangedRatioShot, 'today--done--360--light.png');
    const decision = decideVisualCi({ changed: [], added: [], removed: [], labels: [], accessibilityProblems: [] });
    const summary = renderStepSummary(comparison, decision, {
      base: 'origin/main', head: 'HEAD',
      baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    });
    assert.match(summary, /Raw noise \(non-failing shots\): max channel Δ \*\*50\*\*/);
    assert.match(summary, /max changed-pixel ratio \*\*0\.000100\*\*/);
    assert.match(summary, /Near misses \(0 < changed pixels <= 16\):/);
    assert.match(summary, /- `today--done--360--light\.png`: 1 changed px/);
    assert.match(summary, /changed-pixel cap > 16/);
  });

  it('reads labels from the injected live source, falling back to payload labels on failure', async () => {
    const changed = [{ file: 'edition--default--360--light.png' }];
    const base = { changed, added: [], removed: [], accessibilityProblems: [] };

    // The API has the label even though the surviving event payload did not.
    const fromApi = await decideVisualCiWithLabels({ ...base, payloadLabels: [], fetchLabels: async () => ['visual-change'] });
    assert.equal(fromApi.decision.ok, true);
    assert.equal(fromApi.decision.labelAccepted, true);
    assert.deepEqual(fromApi.labels, ['visual-change']);
    assert.equal(fromApi.labelSource, 'api');
    assert.equal(fromApi.labelWarning, null);

    // The API removed the label even though the old event payload still had it.
    const removedFromApi = await decideVisualCiWithLabels({ ...base, payloadLabels: ['visual-change'], fetchLabels: async () => [] });
    assert.equal(removedFromApi.decision.ok, false);
    assert.equal(removedFromApi.decision.labelAccepted, false);
    assert.equal(removedFromApi.labelSource, 'api');
    assert.equal(removedFromApi.labelWarning, null);

    // API failure falls back to the payload labels and records a warning in the summary.
    const failedWithLabel = await decideVisualCiWithLabels({
      ...base, payloadLabels: ['visual-change'], fetchLabels: async () => { throw new Error('rate limited'); },
    });
    assert.equal(failedWithLabel.decision.ok, true);
    assert.equal(failedWithLabel.labelSource, 'payload');
    assert.match(failedWithLabel.labelWarning ?? '', /Could not read live pull request labels/);
    assert.match(failedWithLabel.labelWarning ?? '', /rate limited/);

    // API failure without a payload label still fails; it never fails open.
    const failedWithoutLabel = await decideVisualCiWithLabels({
      ...base, payloadLabels: [], fetchLabels: async () => { throw new Error('offline'); },
    });
    assert.equal(failedWithoutLabel.decision.ok, false);
    assert.equal(failedWithoutLabel.labelSource, 'payload');
    assert.match(failedWithoutLabel.labelWarning ?? '', /offline/);

    // Malformed API data is also a fallback, not an empty authoritative list.
    const malformed = await resolveLabels(['visual-change'], async () => null as unknown as string[]);
    assert.deepEqual(malformed.labels, ['visual-change']);
    assert.equal(malformed.source, 'payload');
    assert.match(malformed.warning ?? '', /not a list/);

    // Local use has no API source and keeps the payload/CLI labels without a warning.
    const local = await decideVisualCiWithLabels({ ...base, payloadLabels: [' visual-change ', ''], fetchLabels: null });
    assert.equal(local.decision.ok, true);
    assert.equal(local.labelSource, 'payload');
    assert.equal(local.labelWarning, null);

    const comparison = await compareShotSets(
      [shot('today--done--360--light.png')],
      [shot('today--done--360--light.png')],
      async () => solid(10, 10, 1, 2, 3),
    );
    const summary = renderStepSummary(comparison, failedWithLabel.decision, {
      base: 'origin/main', head: 'HEAD', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    }, { source: failedWithLabel.labelSource, warning: failedWithLabel.labelWarning });
    assert.match(summary, /\*\*Labels:\*\* Could not read live pull request labels/);
    assert.match(summary, /rate limited/);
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

  it('parses pull request labels from the action flags defensively', () => {
    assert.deepEqual(parseLabels(new Map([['labels-json', ['["visual-change","docs"]']]])), ['visual-change', 'docs']);
    assert.deepEqual(parseLabels(new Map([['labels-json', ['[]']]])), []);
    assert.deepEqual(parseLabels(new Map([['labels-json', ['[oops']]])), []);
    assert.deepEqual(parseLabels(new Map([['labels-json', ['{"a":1}']]])), []);
    assert.deepEqual(parseLabels(new Map([['labels-json', ['["visual-change", 42, null, "  docs  "]']]])), ['visual-change', 'docs']);
    assert.deepEqual(parseLabels(new Map([['labels', [' visual-change , docs ']], ['labels-json', ['["docs"]']]])), ['visual-change', 'docs']);
  });
});
