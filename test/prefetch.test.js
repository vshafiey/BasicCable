import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-prefetch-'));
process.env.AUDIO_LANGUAGE_STRICT = '1';
const { pickPlayable } = await import('../src/prefetch.js');

const item = { video_id: 'tt1:1:1', title: 'Show', season: 1, episode: 1, start: 0, end: 30 * 60000 };
const channel = { id: 1, number: 1, resolution: 1080, options: {} };
// Ranked candidates: score [preferred, resolution rank, hdr, dv, uncached, order], as rankStreams makes them.
const cand = (name, score) => ({ url: name, label: name, score });
const english = [{ codec_name: 'subrip', tags: { language: 'eng' } }];
const probes = (files) => {
  const asked = [];
  const fn = async (url) => {
    asked.push(url);
    return files[url] === undefined ? null : { duration: 1700, subtitles: files[url], audio: [{ tags: { language: 'eng' } }] };
  };
  return { fn, asked };
};

test('a release without subtitles gives way to an equally ranked one that has them', async () => {
  const p = probes({ a: [], b: [], c: english });
  const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0]), cand('b', [1, 0, 0, 0, 0, 1]), cand('c', [1, 0, 0, 0, 0, 2])], item, channel, p.fn);
  assert.equal(got.cand.url, 'c');
});

test('an unlabelled subtitle track does not count, but still plays if nothing better turns up', async () => {
  const unlabelled = [{ codec_name: 'subrip', tags: {} }];
  let p = probes({ a: [], b: unlabelled, c: english });
  let got = await pickPlayable(['a', 'b', 'c'].map((n, i) => cand(n, [1, 0, 0, 0, 0, i])), item, channel, p.fn);
  assert.equal(got.cand.url, 'c');
  p = probes({ a: unlabelled, b: [] });
  got = await pickPlayable(['a', 'b'].map((n, i) => cand(n, [1, 0, 0, 0, 0, i])), item, channel, p.fn);
  assert.equal(got.cand.url, 'a');
});

test('only two more releases are tried, and the first plays when none has subtitles', async () => {
  const p = probes({ a: [], b: [], c: [], d: english });
  const list = ['a', 'b', 'c', 'd'].map((n, i) => cand(n, [1, 0, 0, 0, 0, i]));
  const got = await pickPlayable(list, item, channel, p.fn);
  assert.equal(got.cand.url, 'a');
  assert.deepEqual(p.asked, ['a', 'b', 'c']);
});

test('a lower resolution or uncached release is never picked just for its subtitles', async () => {
  for (const score of [[1, 1, 0, 0, 0, 1], [1, 0, 0, 0, 1, 1]]) {
    const p = probes({ a: [], b: english });
    const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0]), cand('b', score)], item, channel, p.fn);
    assert.equal(got.cand.url, 'a');
    assert.deepEqual(p.asked, ['a'], 'the other release was not probed');
  }
});

test('with subtitles off, the first release that plays is used', async () => {
  const p = probes({ a: [], b: english });
  const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0]), cand('b', [1, 0, 0, 0, 0, 1])], item, { ...channel, options: { subtitles: 'off' } }, p.fn);
  assert.equal(got.cand.url, 'a');
  assert.deepEqual(p.asked, ['a']);
});

test('releases that fail to probe are skipped as before', async () => {
  const p = probes({ b: english });
  const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0]), cand('b', [1, 1, 0, 0, 0, 1])], item, channel, p.fn);
  assert.equal(got.cand.url, 'b');
  assert.equal(await pickPlayable([cand('x', [1, 0, 0, 0, 0, 0])], item, channel, p.fn), null);
});


test('a German Easynews filename can beat an explicitly English file when audio tags are missing', async () => {
  const german = cand('german', [0, 0, 0, 0, 0, 0]);
  german.label = 'Mac Gyver S06E21 Folge 125 Lektion in Sachen Freundschaft.avi';
  const englishFile = cand('english', [1, 0, 0, 0, 0, 1]);
  englishFile.label = 'MacGyver S06E21 1080p BluRay EN';
  const probeFn = async (url) => ({
    duration: 1700,
    subtitles: [],
    audio: url === 'german' ? [{ tags: { language: 'und' } }] : [{ tags: { language: 'eng' } }],
  });
  const got = await pickPlayable([german, englishFile], item,
    { ...channel, options: { audioLanguage: 'deu', subtitles: 'off' } }, probeFn);
  assert.equal(got.cand.url, 'german');
});


test('a release with only untagged audio is a last-resort fallback, but no-audio and mixed-language releases are not', async () => {
  const unknown = [{ tags: { language: 'und' } }];
  const russian = [{ tags: { language: 'rus' } }];
  const probeFn = async (url) => ({
    duration: 1700,
    subtitles: [],
    audio: url === 'unknown' ? unknown : url === 'mixed' ? [...unknown, ...russian] : russian,
  });
  const got = await pickPlayable(
    [cand('russian', [1, 0, 0, 0, 0, 0]), cand('unknown', [1, 0, 0, 0, 0, 1])],
    item, { ...channel, options: { subtitles: 'off' } }, probeFn
  );
  assert.equal(got.cand.url, 'unknown');
  const mixed = await pickPlayable([cand('mixed', [1, 0, 0, 0, 0, 0])], item,
    { ...channel, options: { subtitles: 'off' } }, probeFn);
  assert.equal(mixed, null, 'an untagged track does not override a known unwanted language in the same file');
});
