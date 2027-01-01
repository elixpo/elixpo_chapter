import test from 'node:test';
import assert from 'node:assert/strict';
import { SaxesParser } from 'saxes';
import * as pixelAvatar from '../src/utils/pixelAvatar.js';

const PREFIX = 'data:image/svg+xml;base64,';

const GENERATORS = [
  ['generatePixelAvatar', pixelAvatar.generatePixelAvatar],
  ['generateProfileBanner', pixelAvatar.generateProfileBanner],
  ['generateBlogBanner', pixelAvatar.generateBlogBanner],
  ['generateBlogThumbnail', pixelAvatar.generateBlogThumbnail],
  ['generatePixelAvatarAesthetic', pixelAvatar.generatePixelAvatarAesthetic],
  ['generateProfileBannerAesthetic', pixelAvatar.generateProfileBannerAesthetic],
  ['generateBlogBannerAesthetic', pixelAvatar.generateBlogBannerAesthetic],
  ['generateBlogThumbnailAesthetic', pixelAvatar.generateBlogThumbnailAesthetic],
  ['generatePixelAvatarClassic', pixelAvatar.generatePixelAvatarClassic],
  ['generateProfileBannerClassic', pixelAvatar.generateProfileBannerClassic],
  ['generateBlogBannerClassic', pixelAvatar.generateBlogBannerClassic],
  ['generateBlogThumbnailClassic', pixelAvatar.generateBlogThumbnailClassic],
];

const SEEDS = ['alice', 'bob', 'charlie', 'user-1', 'user-2'];

function decodeSvg(dataUrl) {
  assert.equal(typeof dataUrl, 'string');
  assert.ok(dataUrl.startsWith(PREFIX), `expected base64 SVG data URL, got ${dataUrl.slice(0, 40)}`);
  const base64 = dataUrl.slice(PREFIX.length);
  assert.ok(base64.length > 0, 'base64 payload is empty');
  return Buffer.from(base64, 'base64').toString('utf8');
}

function assertWellFormedSvg(svg) {
  assert.ok(svg.startsWith('<svg'), `expected SVG to start with <svg, got ${svg.slice(0, 20)}`);
  assert.ok(svg.endsWith('</svg>'), `expected SVG to end with </svg>, got ${svg.slice(-20)}`);
  assert.match(svg, /^<svg[^>]*\sxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const rootTags = [];
  assert.doesNotThrow(() => {
    const parser = new SaxesParser();
    parser.on('error', (err) => { throw err; });
    parser.on('opentag', (tag) => { if (rootTags.length === 0) rootTags.push(tag.name); });
    parser.write(svg).close();
  }, 'decoded SVG must parse as well-formed XML');
  assert.deepEqual(rootTags, ['svg']);
}

test('exports exactly the twelve expected generate... functions', () => {
  const exportedGenerators = Object.keys(pixelAvatar)
    .filter((key) => key.startsWith('generate') && typeof pixelAvatar[key] === 'function')
    .sort();
  assert.deepEqual(exportedGenerators, GENERATORS.map(([name]) => name).sort());
});

for (const [name, generate] of GENERATORS) {
  test(`${name} returns well-formed SVG data URLs and is deterministic per seed`, () => {
    for (const seed of SEEDS) {
      const output = generate(seed);
      const svg = decodeSvg(output);
      assertWellFormedSvg(svg);
      assert.equal(generate(seed), output, `${name} must be deterministic for seed ${seed}`);
    }
  });

  test(`${name} gives different outputs for different seeds`, () => {
    const outputs = SEEDS.map((seed) => generate(seed));
    for (let i = 0; i < SEEDS.length; i++) {
      for (let j = i + 1; j < SEEDS.length; j++) {
        assert.notEqual(
          outputs[i],
          outputs[j],
          `${name} produced identical output for seeds "${SEEDS[i]}" and "${SEEDS[j]}"`,
        );
      }
    }
  });
}

test('hashSeed never returns a negative number', () => {
  const seeds = [
    '', 'default', 'a', 'abc', 'alice', '0', '0'.repeat(500), 'z'.repeat(10000),
    'the quick brown fox jumps over the lazy dog 1234567890',
    '😀🎨✨'.repeat(200), '\u0000\u0001\u007f\uFFFF', 'ΣΟΦΟΣ', '测试种子',
  ];
  for (const seed of seeds) {
    const h = pixelAvatar.hashSeed(seed);
    assert.ok(Number.isInteger(h) && h >= 0, `hashSeed(${JSON.stringify(seed)}) returned ${h}`);
  }
});

test('hashSeed treats empty or missing seeds like "default"', () => {
  const fallback = pixelAvatar.hashSeed('default');
  for (const seed of [undefined, null, '', false, 0]) {
    assert.equal(pixelAvatar.hashSeed(seed), fallback, `expected seed ${String(seed)} to fall back to "default"`);
  }
});

function differentTintSeed(seed, paletteLength) {
  const baseIndex = pixelAvatar.hashSeed(seed) % paletteLength;
  for (let i = 0; i < 1000; i++) {
    const candidate = `tint-${i}`;
    if (pixelAvatar.hashSeed(candidate) % paletteLength !== baseIndex) return candidate;
  }
  throw new Error('could not find a tint seed with a different palette index');
}

for (const [name, generateBanner, palettes] of [
  ['generateProfileBanner', pixelAvatar.generateProfileBanner, pixelAvatar.BRUTALIST_PALETTES],
  ['generateProfileBannerAesthetic', pixelAvatar.generateProfileBannerAesthetic, pixelAvatar.AESTHETIC_PALETTES],
  ['generateProfileBannerClassic', pixelAvatar.generateProfileBannerClassic, pixelAvatar.CLASSIC_PALETTES],
]) {
  test(`${name} tintSeed changes the palette`, () => {
    const seed = 'profile-seed';
    const tintSeed = differentTintSeed(seed, palettes.length);
    const basePalette = palettes[pixelAvatar.hashSeed(seed) % palettes.length];
    const tintPalette = palettes[pixelAvatar.hashSeed(tintSeed) % palettes.length];
    assert.notDeepEqual(basePalette, tintPalette);

    const defaultSvg = decodeSvg(generateBanner(seed));
    assert.equal(generateBanner(seed, undefined), generateBanner(seed));
    assert.equal(generateBanner(seed, null), generateBanner(seed));
    for (const color of basePalette) assert.ok(defaultSvg.includes(color), `expected default palette color ${color}`);

    const tintedSvg = decodeSvg(generateBanner(seed, tintSeed));
    assertWellFormedSvg(tintedSvg);
    assert.notEqual(tintedSvg, defaultSvg, 'changing tintSeed must change the rendered banner');
    for (const color of tintPalette) assert.ok(tintedSvg.includes(color), `expected tinted palette color ${color}`);
  });
}

for (const [name, generateBanner] of [
  ['generateProfileBanner', pixelAvatar.generateProfileBanner],
  ['generateProfileBannerAesthetic', pixelAvatar.generateProfileBannerAesthetic],
  ['generateProfileBannerClassic', pixelAvatar.generateProfileBannerClassic],
]) {
  test(`${name} is deterministic for the same (seed, tintSeed)`, () => {
    const seed = 'profile-seed';
    const tintSeed = 'tint-42';
    const first = generateBanner(seed, tintSeed);
    const second = generateBanner(seed, tintSeed);
    assert.equal(first, second, `${name} must be deterministic for same (seed, tintSeed)`);
    const svg = decodeSvg(first);
    assertWellFormedSvg(svg);
  });
}

for (const [name, generateBanner, palettes] of [
  ['generateProfileBanner', pixelAvatar.generateProfileBanner, pixelAvatar.BRUTALIST_PALETTES],
  ['generateProfileBannerAesthetic', pixelAvatar.generateProfileBannerAesthetic, pixelAvatar.AESTHETIC_PALETTES],
  ['generateProfileBannerClassic', pixelAvatar.generateProfileBannerClassic, pixelAvatar.CLASSIC_PALETTES],
]) {
  test(`${name} different tint seeds produce different banners`, () => {
    const seed = 'profile-seed';
    const paletteLength = palettes.length;
    const baseIndex = pixelAvatar.hashSeed(seed) % paletteLength;
    const used = new Set([baseIndex]);
    const tints = [];
    for (let i = 0; i < 1000 && tints.length < 2; i++) {
      const candidate = `tint-${i}`;
      const index = pixelAvatar.hashSeed(candidate) % paletteLength;
      if (used.has(index)) continue;
      used.add(index);
      tints.push(candidate);
    }
    assert.equal(tints.length, 2, `found two distinct tint seeds for ${name}`);
    const a = decodeSvg(generateBanner(seed, tints[0]));
    const b = decodeSvg(generateBanner(seed, tints[1]));
    assertWellFormedSvg(a);
    assertWellFormedSvg(b);
    assert.notEqual(
      a,
      b,
      `${name} produced identical output for tint seeds "${tints[0]}" and "${tints[1]}"`,
    );
  });
}
