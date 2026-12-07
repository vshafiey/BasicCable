import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DateTime } from 'luxon';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-sched-'));
process.env.TZ = 'America/New_York';
const { store } = await import('../src/db.js');
const { buildChannel, slotOccurrences, extendItem, replaceItem, markUnplayable, isUnplayable } = await import('../src/scheduler.js');
const { globToRegExp, parseRuntime, playableEpisodes } = await import('../src/metadata.js');

const ZONE = 'America/New_York';
store.saveSettings({ timezone: ZONE });

// Seed the metadata cache so no network is needed.
function seedSeries(id, name, runtime, seasons, perSeason) {
  const videos = [];
  for (let se = 1; se <= seasons; se++) {
    for (let ep = 1; ep <= perSeason; ep++) videos.push({ id: `${id}:${se}:${ep}`, season: se, episode: ep, title: `${name} ${se}x${ep}`, released: '2010-01-01T00:00:00Z' });
  }
  videos.push({ id: `${id}:0:1`, season: 0, episode: 1, title: 'Special', released: '2010-01-01T00:00:00Z' });
  videos.push({ id: `${id}:9:1`, season: 9, episode: 1, title: 'Future', released: '2099-01-01T00:00:00Z' });
  store.cacheSet(`meta:series:${id}`, { id, type: 'series', name, poster: '', background: '', description: '', runtime, videos });
}
seedSeries('tt001', 'Sitcom', 21, 2, 10);
seedSeries('tt002', 'Drama', 44, 3, 8);

const HOUR = 3600e3;

function assertContiguous(rows) {
  for (let i = 1; i < rows.length; i++) {
    assert.equal(rows[i].start, rows[i - 1].end, `gap/overlap before ${rows[i].video_id}`);
  }
}

test('helpers', () => {
  assert.equal(parseRuntime('21 min'), 21);
  assert.equal(parseRuntime('1h 30min'), 90);
  assert.equal(parseRuntime('2 h'), 120);
  const re = globToRegExp('Star Trek*');
  assert.ok(re.test('Star Trek: Voyager'));
  assert.ok(re.test('star trek'));
  assert.ok(!re.test('The Star Trek Story'));
  const eps = playableEpisodes({ videos: [
    { id: 'a:1:2', season: 1, episode: 2 }, { id: 'a:1:1', season: 1, episode: 1 }, { id: 'a:0:1', season: 0, episode: 1 },
  ] });
  assert.deepEqual(eps.map((e) => e.id), ['a:1:1', 'a:1:2']);
});

test('slot occurrences follow the configured timezone', () => {
  const from = DateTime.fromISO('2026-10-12T00:00', { zone: ZONE }).toMillis(); // a Monday
  const occ = slotOccurrences([{ id: 1, days: '1,3', start: '20:00', minutes: 60 }], from, from + 7 * 24 * HOUR, ZONE);
  assert.deepEqual(occ.map((o) => DateTime.fromMillis(o.start, { zone: ZONE }).toFormat('ccc HH:mm')), ['Mon 20:00', 'Wed 20:00']);
});

test('auto-fill plus a nightly slot builds a contiguous, ordered guide', async () => {
  const ch = store.createChannel({ name: 'Test', round_minutes: 5 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt001', name: 'Sitcom' });
  store.addSlot(ch.id, { days: '1,2,3,4,5,6,7', start: '20:00', minutes: 90, content: { kind: 'series', ref: 'tt002', name: 'Drama' } });

  const now = DateTime.fromISO('2026-10-14T18:07', { zone: ZONE }).toMillis();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, 0, Infinity);
  assert.ok(rows.length > 20);
  assertContiguous(rows);

  // Guide starts on the half hour before "now".
  assert.equal(DateTime.fromMillis(rows[0].start, { zone: ZONE }).toFormat('HH:mm'), '18:00');
  // Sitcom: 21 min rounded to 25, episodes in order, no specials or unreleased episodes.
  const sitcom = rows.filter((r) => r.meta_id === 'tt001');
  assert.equal(sitcom[0].video_id, 'tt001:1:1');
  assert.equal(sitcom[1].video_id, 'tt001:1:2');
  assert.ok(sitcom.every((r) => r.season >= 1 && r.season <= 2));
  assert.equal(sitcom[0].end - sitcom[0].start, 25 * 60e3);

  // Every 20:00 starts the Drama slot, which fits two 45-minute episodes exactly.
  const slotStarts = rows.filter((r) => DateTime.fromMillis(r.start, { zone: ZONE }).toFormat('HH:mm') === '20:00');
  assert.ok(slotStarts.length >= 2);
  for (const r of slotStarts) assert.equal(r.meta_id, 'tt002');
  const drama = rows.filter((r) => r.meta_id === 'tt002');
  assert.deepEqual(drama.slice(0, 4).map((r) => r.video_id), ['tt002:1:1', 'tt002:1:2', 'tt002:1:3', 'tt002:1:4']);
  // The fill block before 20:00 never runs into the slot.
  for (const r of rows) {
    const s = DateTime.fromMillis(r.start, { zone: ZONE });
    if (r.meta_id === 'tt001' && s.hour === 19) assert.ok(r.end <= s.set({ hour: 20, minute: 0 }).toMillis());
  }
});

test('rebuilding keeps the current item and rewinds episode cursors', async () => {
  const ch = store.createChannel({ name: 'Rewind', round_minutes: 5 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt001', name: 'Sitcom' });
  const now = DateTime.fromISO('2026-10-14T10:00', { zone: ZONE }).toMillis();
  await buildChannel(ch.id, { now });
  const before = store.epgRange(ch.id, 0, Infinity);
  const later = now + 10 * 60e3;
  await buildChannel(ch.id, { now: later, rebuild: true });
  const after = store.epgRange(ch.id, 0, Infinity);
  assert.equal(after[0].id, before[0].id, 'on-air item survives');
  assert.deepEqual(after.slice(0, 10).map((r) => r.video_id), before.slice(0, 10).map((r) => r.video_id));
  assertContiguous(after);
});

test('extendItem gives an upcoming item its real length and pushes the rest of the guide back', async () => {
  const ch = store.createChannel({ name: 'Extend', round_minutes: 5 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt001', name: 'Sitcom' });
  await buildChannel(ch.id);
  const now = Date.now();
  const before = store.epgRange(ch.id, now, Infinity);
  const target = before.find((r) => r.start > now);
  const onAir = store.epgAt(ch.id, now);
  // A 31-minute "Superfan" file in a 25-minute slot -> 35 minutes with 5-minute rounding.
  assert.equal(await extendItem(ch.id, target.id, target.start + 35 * 60e3), true);
  const after = store.epgRange(ch.id, 0, Infinity);
  const row = after.find((r) => r.id === target.id);
  assert.equal(row.end - row.start, 35 * 60e3);
  assertContiguous(after);
  // The next item now starts where the longer one ends, and continues the episode order.
  const nextRow = after[after.indexOf(row) + 1];
  assert.equal(nextRow.start, row.end);
  assert.equal(nextRow.video_id, before[before.indexOf(target) + 1].video_id);
  // Items already on air are never changed.
  if (onAir) assert.equal(await extendItem(ch.id, onAir.id, onAir.end + 10 * 60e3), false);
});

test('an unplayable upcoming episode is replaced by the next one in order, and the show carries on', async () => {
  const ch = store.createChannel({ name: 'Skip', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt002', name: 'Drama' });
  await buildChannel(ch.id);
  const now = Date.now();
  const before = store.epgRange(ch.id, now, Infinity);
  const target = before.find((r) => r.start > now);
  markUnplayable(target.video_id);
  assert.equal(await replaceItem(ch.id, target.id), true);
  const after = store.epgRange(ch.id, 0, Infinity);
  assertContiguous(after);
  const swapped = after.find((r) => r.start === target.start);
  assert.notEqual(swapped.video_id, target.video_id);
  // Same slot, now the episode that would have come next, and the order continues from there.
  assert.equal(swapped.video_id, before[before.indexOf(target) + 1].video_id);
  assert.ok(!after.some((r) => r.start >= target.start && r.video_id === target.video_id), 'bad episode not rescheduled');
});

test('an unplayable episode that is already on air is cut off now and replaced immediately', async () => {
  const ch = store.createChannel({ name: 'SkipNow', round_minutes: 5, fill_mode: 'random' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt002', name: 'Drama' });
  await buildChannel(ch.id);
  const now = Date.now();
  const onAir = store.epgAt(ch.id, now);
  markUnplayable(onAir.video_id);
  assert.equal(await replaceItem(ch.id, onAir.id, { now }), true);
  const cut = store.get('SELECT * FROM epg WHERE id = ?', onAir.id);
  assert.equal(cut.end, now);
  const replacement = store.epgAt(ch.id, now);
  assert.equal(replacement.start, now);
  assert.notEqual(replacement.video_id, onAir.video_id);
  // Random mode never picks an unplayable episode again.
  const later = store.epgRange(ch.id, now, Infinity);
  assert.ok(!later.some((r) => r.video_id === onAir.video_id));
  assert.ok(isUnplayable(onAir.video_id));
});

test('maxItemLength allows double-length episodes and extended cuts but not whole seasons', async () => {
  const { maxItemLength } = await import('../src/scheduler.js');
  const ch = { round_minutes: 5 };
  // Sitcom, 21 min: runtime + 90 wins -> 111 -> rounded to 115.
  const sitcom = await maxItemLength({ type: 'series', meta_id: 'tt001' }, ch);
  assert.equal(sitcom, 115 * 60e3);
  assert.ok(71 * 60e3 < sitcom, 'a 71-minute premiere (The Bad Batch "Aftermath") fits');
  assert.ok(10 * 21 * 60e3 > sitcom, 'a whole season in one file does not');
  // Drama, 44 min: runtime + 90 -> 134 -> 135; a two-hour finale fits, an 8-episode season file doesn't.
  const drama = await maxItemLength({ type: 'series', meta_id: 'tt002' }, ch);
  assert.equal(drama, 135 * 60e3);
  assert.ok(8 * 44 * 60e3 > drama);
});

test('repairGuide skips an over-stretched on-air item and replans stretched upcoming ones', async () => {
  const { repairGuide } = await import('../src/repair.js');
  const ch = store.createChannel({ name: 'Repair', round_minutes: 5 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt002', name: 'Drama' });
  await buildChannel(ch.id);
  const now = Date.now();
  const onAir = store.epgAt(ch.id, now);
  const upcoming = store.epgAfter(ch.id, onAir.start);
  // Simulate the old bug: the on-air item holds 9 hours, the next one 4.
  store.run('UPDATE epg SET end = ? WHERE id = ?', onAir.start + 9 * 3600e3, onAir.id);
  store.run('UPDATE epg SET start = ?, end = ? WHERE id = ?', onAir.start + 9 * 3600e3, onAir.start + 13 * 3600e3, upcoming.id);
  store.run('DELETE FROM epg WHERE channel_id = ? AND start > ? AND id != ?', ch.id, onAir.start, upcoming.id);
  const fixed = await repairGuide({ now });
  assert.ok(fixed.some((f) => /skipped/.test(f)), fixed.join('\n'));
  assert.equal(store.get('SELECT end FROM epg WHERE id = ?', onAir.id).end, now, 'on-air item is cut off now');
  const rows = store.epgRange(ch.id, now, Infinity).filter((r) => r.start >= now);
  assert.ok(rows.length > 5);
  for (const r of rows) assert.ok(r.end - r.start <= 135 * 60e3, `${r.video_id} is ${(r.end - r.start) / 60e3} min`);
  assertContiguous(rows);
  assert.deepEqual(await repairGuide(), [], 'second pass finds nothing');
});

test('a series runtime that is really the whole-series total is split per episode', async () => {
  const { episodeRuntime } = await import('../src/metadata.js');
  // Cinemeta lists Planet Earth as "538 min" for its 11 episodes.
  seedSeries('tt003', 'Nature Doc', 538, 1, 11);
  const meta = store.cacheGet('meta:series:tt003', 3600e3);
  // 538 min over the 12 regular-season videos seedSeries makes (11 plus one dated in the future) ≈ 45 per episode.
  assert.equal(episodeRuntime(meta), 45);
  assert.equal(episodeRuntime({ type: 'series', runtime: 44, videos: [] }), 44);
  assert.equal(episodeRuntime({ type: 'movie', runtime: 170 }), 170);
  const ch = store.createChannel({ name: 'Nature', round_minutes: 5 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt003', name: 'Nature Doc' });
  await buildChannel(ch.id);
  const rows = store.epgRange(ch.id, Date.now(), Infinity);
  assert.ok(rows.every((r) => r.end - r.start <= 60 * 60e3), `slots: ${[...new Set(rows.map((r) => (r.end - r.start) / 60e3))]}`);
});

test('no-repeat window: nothing airs twice within the channel\'s window while something fresh is available', async () => {
  seedSeries('tt010', 'Tiny', 30, 1, 4); // 4 episodes
  seedSeries('tt011', 'Long', 30, 5, 10); // 50 episodes
  const ch = store.createChannel({ name: 'NoRepeat', round_minutes: 0, fill_mode: 'random', options: { noRepeatDays: 1 } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt010', name: 'Tiny' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt011', name: 'Long' });
  const now = DateTime.fromISO('2026-10-14T06:00', { zone: ZONE }).toMillis();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, 0, Infinity);
  assert.ok(rows.length >= 90);
  const last = new Map();
  for (const r of rows) {
    if (last.has(r.video_id)) assert.ok(r.start - last.get(r.video_id) >= 24 * HOUR, `${r.video_id} repeated after ${(r.start - last.get(r.video_id)) / HOUR}h`);
    last.set(r.video_id, r.start);
  }
});

test('recently shown: aired items are recorded and block repeats on the next plan', async () => {
  const { recordAired, recentlyShown } = await import('../src/history.js');
  seedSeries('tt012', 'Trio', 30, 1, 3);
  const ch = store.createChannel({ name: 'History', round_minutes: 0, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt012', name: 'Trio' });
  const day = DateTime.fromISO('2026-10-12T10:00', { zone: ZONE }).toMillis(); // Monday 10am
  // Monday 10am: S01E01 aired in full; 10:30 S01E02 was cut short after 10 minutes.
  const row = (video, start, end, truncated = 0) => store.run(
    `INSERT INTO epg(channel_id, start, end, type, meta_id, video_id, title, episode_title, season, episode, origin, truncated)
     VALUES (?, ?, ?, 'series', 'tt012', ?, 'Trio', '', 1, ?, 'fill', ?)`, ch.id, start, end, video, Number(video.split(':')[2]), truncated);
  row('tt012:1:1', day, day + 30 * 60e3);
  row('tt012:1:2', day + 30 * 60e3, day + 40 * 60e3, 1);
  recordAired(day + 60 * 60e3);
  const hist = recentlyShown(ch.id, { now: day + 60 * 60e3 });
  assert.deepEqual(hist.map((h) => [h.video_id, h.complete]), [['tt012:1:2', 0], ['tt012:1:1', 1]]);
  // Recording again changes nothing.
  assert.equal(recordAired(day + 60 * 60e3), 0);

  // Wednesday: the guide is gone (pruned), but the history remembers Monday. Default window: 3 days.
  store.run('DELETE FROM epg WHERE channel_id = ?', ch.id);
  const wed = day + 2 * 24 * HOUR;
  await buildChannel(ch.id, { now: wed });
  let rows = store.epgRange(ch.id, wed, wed + 6 * HOUR);
  assert.notEqual(rows[0].video_id, 'tt012:1:1', 'Monday\'s episode is not shown again on Wednesday');
  assert.ok(rows.some((r) => r.video_id === 'tt012:1:2'), 'the cut-short episode may air again');
  // With only three episodes something has to repeat eventually; it's whatever aired longest ago.
  assert.ok(rows.length > 3);

  // Thursday 10am onwards, Monday's episode is fair game again; with the window off it is right away.
  store.updateChannel(ch.id, { options: { noRepeatDays: 0 } });
  store.run('DELETE FROM epg WHERE channel_id = ?', ch.id);
  store.run('DELETE FROM cursors WHERE channel_id = ?', ch.id);
  await buildChannel(ch.id, { now: wed });
  rows = store.epgRange(ch.id, wed, wed + 6 * HOUR);
  assert.equal(rows[0].video_id, 'tt012:1:1');
});

test('commercial breaks get room in the guide after each program', async () => {
  const ads = await import('../src/commercials.js');
  seedSeries('tt020', 'Half Hour', 24, 1, 6);
  const plain = store.createChannel({ name: 'No Ads', round_minutes: 5 });
  const withAds = store.createChannel({ name: 'With Ads', round_minutes: 5, options: { commercialsPerBreak: 2, commercialBundles: ['Test Spots'] } });
  for (const ch of [plain, withAds]) store.addSource(ch.id, { kind: 'series', ref: 'tt020', name: 'Half Hour' });
  store.run(`INSERT INTO commercials(bundle, file, size, mtime, duration, status, added_at) VALUES ('Test Spots', 'a.mp4', 1, 1, 60, 'ready', 0), ('Test Spots', 'b.mp4', 1, 1, 60, 'ready', 0)`);
  ads._test.bump();
  const now = DateTime.fromISO('2026-10-14T09:00', { zone: ZONE }).toMillis();
  await buildChannel(plain.id, { now });
  await buildChannel(withAds.id, { now });
  const len = (id) => { const r = store.epgRange(id, now, Infinity)[0]; return (r.end - r.start) / 60e3; };
  assert.equal(len(plain.id), 25, '24 min rounded to 25');
  assert.equal(len(withAds.id), 30, '24 min + 2 × 1 min of commercials, rounded to 30');
});

test('a guide restarted after an on-air cut never overlaps the cut item', async () => {
  seedSeries('tt021', 'Cut', 30, 1, 5);
  const ch = store.createChannel({ name: 'Cut', round_minutes: 0 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt021', name: 'Cut' });
  const halfHour = DateTime.fromISO('2026-10-14T13:00', { zone: ZONE }).toMillis();
  // 13:00 item cut at 13:04 with nothing after it; the guide is built again at 13:07.
  store.run(`INSERT INTO epg(channel_id, start, end, type, meta_id, video_id, title, origin, truncated) VALUES (?, ?, ?, 'series', 'tt021', 'tt021:1:1', 'Cut', 'fill', 1)`,
    ch.id, halfHour, halfHour + 4 * 60e3);
  await buildChannel(ch.id, { now: halfHour + 7 * 60e3 });
  const rows = store.epgRange(ch.id, 0, Infinity);
  assertContiguous(rows);
  assert.equal(rows[1].start, halfHour + 4 * 60e3);
});

test('the guide follows the stream: an early start moves everything after it, content unchanged', async () => {
  const { retimeFrom } = await import('../src/scheduler.js');
  seedSeries('tt030', 'Follow', 22, 2, 10);
  const ch = store.createChannel({ name: 'Follow', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt030', name: 'Follow' });
  const now = DateTime.fromISO('2026-10-21T00:00', { zone: ZONE }).toMillis();
  await buildChannel(ch.id, { now });
  const before = store.epgRange(ch.id, now, Infinity);
  const [a, b, c] = before;
  assert.equal(b.end - b.start, 25 * 60e3);
  // The file for "a" ended 3 minutes early: "b" really starts then.
  assert.equal(await retimeFrom(ch.id, b.id, b.start - 3 * 60e3), true);
  const after = store.epgRange(ch.id, now, Infinity);
  assertContiguous(after);
  assert.deepEqual(after.map((r) => r.video_id), before.map((r) => r.video_id), 'same programs, same order');
  assert.equal(after[0].end, a.end - 3 * 60e3, 'the previous program now ends when it really did');
  assert.equal(after[1].start, b.start - 3 * 60e3);
  assert.equal(after[2].start, c.start - 3 * 60e3);
  assert.equal(after.at(-1).end, before.at(-1).end - 3 * 60e3);
  // Nothing to do for a start within a second, or for a row that's gone.
  assert.equal(await retimeFrom(ch.id, after[1].id, after[1].start + 500), false);
  assert.equal(await retimeFrom(ch.id, 999999, now), false);
  // A later start works the same way (a longer file).
  assert.equal(await retimeFrom(ch.id, after[2].id, after[2].start + 90e3), true);
  const later = store.epgRange(ch.id, now, Infinity);
  assertContiguous(later);
  assert.equal(later[1].end - later[1].start, 25 * 60e3 + 90e3);
});

test('the guide follows the stream but weekly time slots stay where they are', async () => {
  const { retimeFrom } = await import('../src/scheduler.js');
  seedSeries('tt031', 'Filler', 22, 2, 10);
  seedSeries('tt032', 'Primetime', 44, 2, 10);
  const ch = store.createChannel({ name: 'Slotted', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt031', name: 'Filler' });
  store.addSlot(ch.id, { days: '1,2,3,4,5,6,7', start: '20:00', minutes: 60, content: { kind: 'series', ref: 'tt032', name: 'Primetime' } });
  const now = DateTime.fromISO('2026-10-21T18:00', { zone: ZONE }).toMillis();
  const eight = DateTime.fromISO('2026-10-21T20:00', { zone: ZONE }).toMillis();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now, eight + 2 * HOUR);
  const second = rows[1];
  assert.equal(await retimeFrom(ch.id, second.id, second.start - 4 * 60e3), true);
  const after = store.epgRange(ch.id, now, eight + 2 * HOUR);
  assertContiguous(after);
  const slotRow = after.find((r) => r.meta_id === 'tt032');
  assert.equal(slotRow.start, eight, 'the 8 PM slot still starts at 8 PM');
  assert.equal(after[after.indexOf(slotRow) - 1].end, eight, 'the program before it runs on to 8 PM');
  // Pushing programs later into the slot isn't done by shifting; the caller replans instead.
  const last = after[after.indexOf(slotRow) - 1];
  assert.equal(await retimeFrom(ch.id, last.id, last.start + 10 * 60e3), 'conflict');
});

test('a double-length episode already on air gets its full length instead of being cut off', async () => {
  const { fitGuideToFile } = await import('../src/prefetch.js');
  seedSeries('tt040', 'Bad Batch', 25, 1, 16);
  const ch = store.createChannel({ name: 'Premiere', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt040', name: 'Bad Batch' });
  const start = Date.now() - 24 * 60e3; // tuned in 24 minutes into "Aftermath"
  await buildChannel(ch.id, { now: start });
  const [onAir, next] = store.epgRange(ch.id, start, Infinity);
  assert.equal(onAir.end - onAir.start, 25 * 60e3);
  await fitGuideToFile(onAir, store.getChannel(ch.id), { info: { duration: 71 * 60 } }, { onAir: true });
  const [a, b] = store.epgRange(ch.id, start, Infinity);
  assert.equal(a.end - a.start, 71 * 60e3, 'the whole 71 minutes');
  assert.equal(b.video_id, next.video_id, 'the same program follows, just later');
  assert.equal(b.start, a.end);
  // On air, a shorter file is left for the next program's start to correct.
  await fitGuideToFile(a, store.getChannel(ch.id), { info: { duration: 20 * 60 } }, { onAir: true });
  assert.equal(store.get('SELECT end FROM epg WHERE id = ?', a.id).end, a.end);
});

test('Skip starts the next program now and moves the rest up, once per link', async () => {
  const { skipToNext } = await import('../src/playout.js');
  seedSeries('tt042', 'Skippable', 30, 1, 10);
  const ch = store.createChannel({ name: 'Skip', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt042', name: 'Skippable' });
  const t0 = Date.now() - 10 * 60e3;
  await buildChannel(ch.id, { now: t0 });

  // buildChannel aligns its first row to the half-hour. Depending on when this test starts,
  // that row may already have ended; use the item actually on air rather than assuming rows[0].
  const current = store.epgAt(ch.id, Date.now());
  assert.ok(current, 'there is a program on air');
  const before = store.epgRange(ch.id, current.start, current.start + 6 * HOUR);
  const [cur, next, after] = before;
  assert.ok(cur && next && after, 'the guide has a current item and two following items');
  assert.equal(cur.id, current.id);
  assert.equal(await skipToNext(ch.id, next.id), null, 'a link for another program skips nothing');

  const at = Date.now();
  const res = await skipToNext(ch.id, cur.id);
  assert.equal(res.skipped.id, cur.id);
  assert.equal(res.now.id, next.id, 'the next program in the guide, not a new pick');
  const rows = store.epgRange(ch.id, cur.start, cur.start + 6 * HOUR);
  const cut = rows.find((r) => r.id === cur.id);
  assert.ok(Math.abs(cut.end - at) < 2000, 'the skipped program ends now');
  const moved = rows.find((r) => r.id === next.id);
  assert.equal(moved.start, cut.end);
  assert.equal(moved.end - moved.start, next.end - next.start, 'and keeps its length');
  const shift = after.start - rows.find((r) => r.id === after.id).start;
  assert.ok(Math.abs(shift - (cur.end - at)) < 2000, 'everything after moves up by the time that was left');
  assert.deepEqual(rows.slice(1, 6).map((r) => r.video_id), before.slice(1, 6).map((r) => r.video_id), 'same order');
  assertContiguous(rows);

  assert.equal(await skipToNext(ch.id, cur.id), null, 'the same link again (a player retrying) does nothing');
  assert.equal(store.epgAt(ch.id, Date.now()).id, next.id);
});

test('a half-length episode is learned and its slot shortened, not ignored', async () => {
  const { fitGuideToFile } = await import('../src/prefetch.js');
  const { fileFact } = await import('../src/lengths.js');
  seedSeries('tt041', 'Half Hour Pair', 25, 1, 6); // listed at 25 min, each file one 11-minute segment
  const ch = store.createChannel({ name: 'Segments', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt041', name: 'Half Hour Pair' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const item = store.epgRange(ch.id, now, Infinity).find((r) => r.start > now);
  const next = store.epgAfter(ch.id, item.start);
  assert.equal(item.end - item.start, 25 * 60e3);
  await fitGuideToFile(item, store.getChannel(ch.id), { info: { duration: 11 * 60 } });
  assert.equal(fileFact(item.video_id, store.getChannel(ch.id).resolution)?.seconds, 660, 'its length is remembered');
  const fitted = store.get('SELECT * FROM epg WHERE id = ?', item.id);
  assert.equal(fitted.end - fitted.start, 11 * 60e3, 'the slot is the file, not 25 minutes');
  const after = store.epgAfter(ch.id, fitted.start);
  assert.equal(after.video_id, next.video_id, 'the same episode follows, just earlier');
  assert.equal(after.start, fitted.end);
});

test('a channel whose titles all failed recently still gets a guide instead of "nothing on"', async () => {
  seedSeries('tt050', 'Outage A', 30, 1, 3);
  seedSeries('tt051', 'Outage B', 30, 1, 3);
  const ch = store.createChannel({ name: 'Outage', round_minutes: 5 });
  store.addSource(ch.id, { kind: 'series', ref: 'tt050', name: 'Outage A' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt051', name: 'Outage B' });
  for (const s of ['tt050', 'tt051']) for (let e = 1; e <= 3; e++) markUnplayable(`${s}:1:${e}`);
  const now = DateTime.fromISO('2026-10-25T05:00', { zone: ZONE }).toMillis();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now, now + 6 * HOUR);
  assert.ok(rows.length >= 10, `guide has ${rows.length} rows`);
  assertContiguous(rows);
});

test('an episode that drifted inside the no-repeat window is swapped just before it airs', async () => {
  const { avoidRepeat } = await import('../src/prefetch.js');
  seedSeries('tt060', 'Drifty', 22, 12, 20); // 240 episodes, ~88 h: more than the window
  const ch = store.createChannel({ name: 'Drift Window', round_minutes: 5, fill_mode: 'random', options: { noRepeatDays: 3 } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt060', name: 'Drifty' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const item = store.epgRange(ch.id, now + 60e3, Infinity).find((r) => r.start > now);
  // It aired 70 hours before this slot: planned outside the window, it has since slid inside.
  store.run(`INSERT INTO history(channel_id, aired_at, ended_at, type, meta_id, video_id, title, season, episode, complete)
    VALUES (?, ?, ?, 'series', 'tt060', ?, 'Drifty', 1, 1, 1)`, ch.id, item.start - 70 * HOUR, item.start - 70 * HOUR + 22 * 60e3, item.video_id);
  const replacement = await avoidRepeat(item, store.getChannel(ch.id));
  assert.ok(replacement, 'swapped');
  assert.notEqual(replacement.video_id, item.video_id);
  assert.equal(replacement.start, item.start, 'same time slot');
  assertContiguous(store.epgRange(ch.id, now - HOUR, Infinity));
  // Checked once per program and time.
  assert.equal(await avoidRepeat(item, store.getChannel(ch.id)), null);
});

test('random episodes come from those not shown lately: never shown first, then the ones shown longest ago', async () => {
  seedSeries('tt070', 'Deck', 22, 1, 40);
  const ch = store.createChannel({ name: 'Least Recent', round_minutes: 5, fill_mode: 'random', options: { noRepeatDays: 3 } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt070', name: 'Deck' });
  const now = Date.now();
  // Episodes 1-30 aired 4 to 33 days ago: all outside the 3-day window, so all allowed. 31-40 never aired.
  for (let ep = 1; ep <= 30; ep++) {
    const at = now - (3 + ep) * 24 * HOUR;
    store.run(`INSERT INTO history(channel_id, aired_at, ended_at, type, meta_id, video_id, title, season, episode, complete)
      VALUES (?, ?, ?, 'series', 'tt070', ?, 'Deck', 1, ?, 1)`, ch.id, at, at + 22 * 60e3, `tt070:1:${ep}`, ep);
  }
  await buildChannel(ch.id, { now });
  const eps = store.epgRange(ch.id, now - HOUR, Infinity).map((r) => Number(r.video_id.split(':')[2]));
  assert.ok(eps.length >= 20, `planned ${eps.length}`);
  assert.deepEqual([...eps.slice(0, 10)].sort((a, b) => a - b), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40], 'the ten never shown come first');
  // Then each pick is from the quarter of the not-yet-planned ones shown longest ago (the higher numbers here),
  // never from last week's.
  const left = Array.from({ length: 30 }, (_, i) => i + 1);
  for (const ep of eps.slice(10, 20)) {
    const oldest = [...left].sort((a, b) => b - a).slice(0, Math.ceil(left.length / 4));
    assert.ok(oldest.includes(ep), `episode ${ep} (shown ${ep + 3} days ago) is among the oldest: ${oldest}`);
    left.splice(left.indexOf(ep), 1);
  }
});

test('a lineup shorter than the window is left alone (nothing fresher to swap in)', async () => {
  const { avoidRepeat } = await import('../src/prefetch.js');
  const { contentMinutes } = await import('../src/scheduler.js');
  seedSeries('tt061', 'Tiny Lineup', 30, 1, 2);
  const ch = store.createChannel({ name: 'Tiny Lineup', round_minutes: 5, fill_mode: 'random', options: { noRepeatDays: 3 } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt061', name: 'Tiny Lineup' });
  assert.equal(await contentMinutes(ch.id), 60, 'two 30-minute episodes');
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now, Infinity).filter((r) => r.start > now);
  const item = rows[2]; // by now both episodes have been planned before it
  assert.equal(await avoidRepeat(item, store.getChannel(ch.id)), null);
  assert.ok(store.epgRange(ch.id, now, Infinity).length >= rows.length, 'guide still full');
});

test('part numbers come from "(1)", "(Part 2)" and ", Part 1" endings, not roman numerals or other words', async () => {
  const { partNumber, partLinks } = await import('../src/scheduler.js');
  assert.equal(partNumber('Broken Bow (1)'), 1);
  assert.equal(partNumber('Who Shot Mr. Burns? (2)'), 2);
  assert.equal(partNumber('Apprentice (Part 2)'), 2);
  assert.equal(partNumber('Graduation, Part 1'), 1);
  assert.equal(partNumber('Part IV'), null);
  assert.equal(partNumber("'Til Death Do Us Part"), null);
  assert.equal(partNumber('Chapter 15: The Believer'), null);
  assert.equal(partNumber('Catch-22'), null);
  // Parts link to the very next episode when it carries the next number, whatever it's called.
  const eps = [
    { id: 'a', title: 'Aliens of London (1)' }, { id: 'b', title: 'World War Three (2)' },
    { id: 'c', title: 'Dalek' }, { id: 'd', title: 'Lone (2)' }, { id: 'e', title: 'Arc (1)' }, { id: 'f', title: 'Arc (1)' },
  ];
  const links = partLinks(eps);
  assert.deepEqual([...links.next].map(([k, v]) => [k, v.id]), [['a', 'b']]);
  assert.deepEqual([...links.later], ['b']);
});

function seedParts(id, name) {
  const titles = { 5: 'Rising (1)', 6: 'Shadow (2)', 7: 'Destroy (3)', 12: 'Finale, Part 1', 13: 'Finale, Part 2', 20: 'Lone (2)' };
  const videos = Array.from({ length: 30 }, (_, i) => ({ id: `${id}:1:${i + 1}`, season: 1, episode: i + 1, title: titles[i + 1] || `${name} ${i + 1}`, released: '2010-01-01T00:00:00Z' }));
  store.cacheSet(`meta:series:${id}`, { id, type: 'series', name, poster: '', background: '', description: '', runtime: 22, videos });
}

/** Every later part airs straight after the part before it, and every first part is followed by the next. */
function assertPartsTogether(rows, id) {
  const ep = (r) => (r?.meta_id === id ? Number(r.video_id.split(':')[2]) : null);
  const chains = { 6: 5, 7: 6, 13: 12 };
  rows.forEach((r, i) => {
    const e = ep(r);
    if (chains[e]) assert.equal(ep(rows[i - 1]), chains[e], `episode ${e} at row ${i} follows ${ep(rows[i - 1])}`);
    const next = Object.keys(chains).find((k) => chains[k] === e);
    if (next && i + 1 < rows.length) assert.equal(ep(rows[i + 1]), Number(next), `episode ${e} at row ${i} is followed by part ${next}`);
  });
}

test('with parts kept together, random episodes play each multi-part story back to back and in order', async () => {
  seedParts('tt090', 'Arcs');
  const ch = store.createChannel({ name: 'Parts Random', round_minutes: 5, fill_mode: 'random', options: { noRepeatDays: 0, keepPartsTogether: true } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt090', name: 'Arcs' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assert.ok(rows.length > 60, `planned ${rows.length}`);
  assertPartsTogether(rows, 'tt090');
  const eps = rows.map((r) => Number(r.video_id.split(':')[2]));
  assert.ok(eps.includes(5) && eps.includes(12), 'the stories do get picked');
  assert.ok(eps.includes(20), 'a "(2)" with no part 1 before it plays on its own');
});

test('with parts kept together, shuffled shows still play the next part straight after, and an extended guide continues the story', async () => {
  seedParts('tt091', 'Arcs Two');
  const ch = store.createChannel({ name: 'Parts Shuffle', round_minutes: 5, fill_mode: 'shuffle', options: { noRepeatDays: 0, keepPartsTogether: true } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt091', name: 'Arcs Two' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt001', name: 'Sitcom' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  let rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assertPartsTogether(rows, 'tt091');
  // Cut the guide right after a part 1, as the planning horizon can, then extend it: part 2 comes next.
  const part1 = rows.find((r) => r.video_id === 'tt091:1:5');
  assert.ok(part1, 'part 1 planned');
  store.run('DELETE FROM epg WHERE channel_id = ? AND start > ?', ch.id, part1.start);
  await buildChannel(ch.id, { now });
  rows = store.epgRange(ch.id, part1.start, Infinity);
  assert.deepEqual(rows.slice(0, 3).map((r) => r.video_id), ['tt091:1:5', 'tt091:1:6', 'tt091:1:7']);
});

test('without the option, later parts are ordinary episodes', async () => {
  seedParts('tt092', 'Arcs Off');
  const ch = store.createChannel({ name: 'Parts Off', round_minutes: 5, fill_mode: 'random', options: { noRepeatDays: 0 } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt092', name: 'Arcs Off' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now - HOUR, Infinity);
  const eps = rows.map((r) => Number(r.video_id.split(':')[2]));
  assert.ok(eps.includes(6) && eps.includes(13), 'later parts get picked on their own');
});

// ---------------------------------------------------------------------------
// Learned file lengths and files holding several episodes

const { fileEpisodes, coveredEpisodes, recordFile } = await import('../src/lengths.js');
const epNo = (r) => Number(r.video_id.split(':')[2]);
const file = (name) => ({ stream: { behaviorHints: { filename: name } } });

/** A 12-episode show whose episodes 3 and 4 are "Endgame (1)" and "Endgame (2)". */
function seedFinale(id, name) {
  const titles = { 3: 'Endgame (1)', 4: 'Endgame (2)' };
  const videos = Array.from({ length: 12 }, (_, i) => ({ id: `${id}:1:${i + 1}`, season: 1, episode: i + 1, title: titles[i + 1] || `${name} ${i + 1}`, released: '2010-01-01T00:00:00Z' }));
  store.cacheSet(`meta:series:${id}`, { id, type: 'series', name, poster: '', background: '', description: '', runtime: 44, videos });
}

test('episode numbers come from the file name, and only consecutive ones count', () => {
  assert.deepEqual(fileEpisodes('Star Trek Voyager S07E25E26 Endgame (1) .mkv'), { season: 7, episodes: [25, 26] });
  assert.deepEqual(fileEpisodes('Battlestar Galactica (2003) - S04E19-E20 - Daybreak (1080p BluRay x265 RZeroX).mkv'), { season: 4, episodes: [19, 20] });
  assert.deepEqual(fileEpisodes('BGS S04E19-20-21 Daybreak EXTENDED (1080p x265 10bit Joy).mkv'), { season: 4, episodes: [19, 20, 21] });
  assert.deepEqual(fileEpisodes('Star Trek- Voyager (S07E25E26) Endgame.mkv'), { season: 7, episodes: [25, 26] });
  assert.deepEqual(fileEpisodes('Battlestar.Galactica.(2003).S04.E19.Extended.1080p.mkv'), { season: 4, episodes: [19] });
  assert.deepEqual(fileEpisodes('Show.S01E05-720p.mkv'), { season: 1, episodes: [5] });
  assert.deepEqual(fileEpisodes('The Office Superfan Episodes S04e03 Dunder Mifflin Infinity Part 1 (Extended Cut).mp4'), { season: 4, episodes: [3] });
  assert.equal(fileEpisodes('Battlestar Galactica (2003) Season 1-4 S01-S04'), null);
  // Clamped to the show's own list (Cinemeta has 19 and 20), and only when it holds the episode asked for.
  const eps = [19, 20].map((e) => ({ id: `bsg:4:${e}`, season: 4, episode: e }));
  const daybreak = { video_id: 'bsg:4:19', season: 4, episode: 19 };
  assert.deepEqual(coveredEpisodes(daybreak, 'BGS S04E19-20-21 Daybreak.mkv', eps), ['bsg:4:19', 'bsg:4:20']);
  assert.equal(coveredEpisodes(daybreak, 'BGS S04E20E21.mkv', eps), null);
  assert.equal(coveredEpisodes(daybreak, 'BGS S04E19.mkv', eps), null);
});

test('the guide plans with real file lengths: the episode\'s own, else the show\'s usual one', async () => {
  seedSeries('tt100', 'Learner', 22, 1, 10);
  const ch = store.createChannel({ name: 'Learned', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt100', name: 'Learner' });
  const rec = (ep, seconds) => recordFile({ videoId: `tt100:1:${ep}`, metaId: 'tt100', resolution: ch.resolution, seconds });
  rec(1, 1261.4); rec(2, 1250); rec(3, 1262); rec(5, 1890.2); // episode 5 is a "Superfan" cut
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assertContiguous(rows);
  const len = (ep) => { const r = rows.find((x) => epNo(x) === ep); return (r.end - r.start) / 1000; };
  assert.equal(len(1), 1262, 'its own length, to the second');
  assert.equal(len(5), 1891);
  // Never played: the median of the single-episode files (1250, 1261.4, 1262, 1890.2 -> 1261.7), not Cinemeta's 22.
  assert.equal(len(4), 1262);
  assert.equal(len(7), 1262);
});

test('a file holding two episodes airs once as both, and the order carries on after the second', async () => {
  seedFinale('tt101', 'Finale Seq');
  recordFile({ videoId: 'tt101:1:3', metaId: 'tt101', resolution: 1080, seconds: 87 * 60, covers: ['tt101:1:3', 'tt101:1:4'] });
  const ch = store.createChannel({ name: 'Combined Seq', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt101', name: 'Finale Seq' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assertContiguous(rows);
  assert.deepEqual(rows.slice(0, 5).map(epNo), [1, 2, 3, 5, 6], 'episode 4 is inside episode 3\'s file');
  const finale = rows[2];
  assert.equal(finale.episode_title, 'Endgame (1) / Endgame (2)');
  assert.equal(finale.end - finale.start, 87 * 60e3);
  assert.ok(!rows.some((r) => epNo(r) === 4), 'never on its own');
});

test('random channels, with or without parts kept together, never air the episode a combined file already holds', async () => {
  for (const [id, keep] of [['tt102', false], ['tt103', true]]) {
    seedFinale(id, `Finale ${id}`);
    recordFile({ videoId: `${id}:1:3`, metaId: id, resolution: 1080, seconds: 87 * 60, covers: [`${id}:1:3`, `${id}:1:4`] });
    const ch = store.createChannel({ name: `Combined ${id}`, round_minutes: 5, fill_mode: 'random', options: { noRepeatDays: 0, keepPartsTogether: keep } });
    store.addSource(ch.id, { kind: 'series', ref: id, name: id });
    const now = Date.now();
    await buildChannel(ch.id, { now });
    const eps = store.epgRange(ch.id, now - HOUR, Infinity).map(epNo);
    assert.ok(eps.includes(3), `${id}: the combined file airs`);
    assert.ok(!eps.includes(4), `${id}: its second half never airs on its own`);
  }
});

test('finding a combined file just before it airs gives it the time and drops the part it holds from what follows', async () => {
  const { fitGuideToFile } = await import('../src/prefetch.js');
  seedFinale('tt104', 'Finale Found');
  const ch = store.createChannel({ name: 'Combined Found', round_minutes: 5, fill_mode: 'sequential', options: { keepPartsTogether: true } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt104', name: 'Finale Found' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  let rows = store.epgRange(ch.id, now - HOUR, Infinity);
  const part1 = rows.find((r) => epNo(r) === 3);
  assert.equal(epNo(rows[rows.indexOf(part1) + 1]), 4, 'planned as two programs to begin with');
  await fitGuideToFile(part1, store.getChannel(ch.id), { info: { duration: 87 * 60 }, cand: file('Finale.Found.S01E03E04.Endgame.mkv') });
  rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assertContiguous(rows);
  const row = rows.find((r) => r.id === part1.id);
  assert.equal(row.end - row.start, 87 * 60e3, 'the whole file');
  assert.equal(row.episode_title, 'Endgame (1) / Endgame (2)');
  assert.equal(epNo(rows[rows.indexOf(row) + 1]), 5, 'the show carries on after the second part');
  assert.ok(!rows.some((r) => r.start > now && epNo(r) === 4), 'the second part is gone from the guide');
  // Next time the release is two separate files: part 2 gets its turn again, straight after part 1.
  await fitGuideToFile(row, store.getChannel(ch.id), { info: { duration: 44 * 60 }, cand: file('Finale.Found.S01E03.Endgame.Part1.mkv') });
  rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assertContiguous(rows);
  const single = rows.find((r) => r.id === part1.id);
  assert.equal(single.end - single.start, 44 * 60e3);
  assert.equal(single.episode_title, 'Endgame (1)');
  assert.equal(epNo(rows[rows.indexOf(single) + 1]), 4);
});

test('a combined file found when part 1 is already on air still gets its time, and part 2 is dropped', async () => {
  const { fitGuideToFile } = await import('../src/prefetch.js');
  seedFinale('tt107', 'Finale On Air');
  const ch = store.createChannel({ name: 'Combined On Air', round_minutes: 5, fill_mode: 'sequential', options: { keepPartsTogether: true } });
  store.addSource(ch.id, { kind: 'series', ref: 'tt107', name: 'Finale On Air' });
  store.run('INSERT INTO cursors(channel_id, key, value) VALUES (?, ?, ?)', ch.id, 'ep:tt107', 'tt107:1:2');
  await buildChannel(ch.id, { now: Date.now() - 5 * 60e3 });
  const onAir = store.epgAt(ch.id, Date.now());
  assert.equal(epNo(onAir), 3, 'part 1 is on air');
  assert.equal(epNo(store.epgAfter(ch.id, onAir.start)), 4);
  await fitGuideToFile(onAir, store.getChannel(ch.id), { info: { duration: 87 * 60 }, cand: file('Finale On Air S01E03E04.mkv') }, { onAir: true });
  const rows = store.epgRange(ch.id, onAir.start, Infinity);
  assertContiguous(rows);
  assert.equal(rows[0].id, onAir.id);
  assert.equal(rows[0].end - rows[0].start, 87 * 60e3, 'the whole file');
  assert.equal(rows[0].episode_title, 'Endgame (1) / Endgame (2)');
  assert.equal(epNo(rows[1]), 5, 'the order carries on after part 2');
  assert.ok(!rows.some((r) => epNo(r) === 4));
});

test('a second part whose file opens with the first is not played under its own name', async () => {
  const { fitGuideToFile } = await import('../src/prefetch.js');
  seedFinale('tt105', 'Finale Late');
  const ch = store.createChannel({ name: 'Combined Late', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt105', name: 'Finale Late' });
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const part2 = store.epgRange(ch.id, now - HOUR, Infinity).find((r) => epNo(r) === 4);
  await fitGuideToFile(part2, store.getChannel(ch.id), { info: { duration: 87 * 60 }, cand: file('Finale Late (S01E03E04) Endgame.mkv') });
  const rows = store.epgRange(ch.id, now - HOUR, Infinity);
  assertContiguous(rows);
  const there = rows.find((r) => r.start === part2.start);
  assert.equal(epNo(there), 5, 'the next episode takes its place');
  assert.ok(!rows.some((r) => r.start >= part2.start && epNo(r) === 4));
});

test('a combined file is allowed its length: maxItemLength counts its episodes, and repairGuide leaves it alone', async () => {
  const { maxItemLength } = await import('../src/scheduler.js');
  const { repairGuide } = await import('../src/repair.js');
  seedFinale('tt106', 'Daybreak');
  const ch = store.createChannel({ name: 'Combined Repair', round_minutes: 5, fill_mode: 'sequential' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt106', name: 'Daybreak' });
  const item = { type: 'series', meta_id: 'tt106', video_id: 'tt106:1:3' };
  assert.ok(await maxItemLength(item, ch) < 152.5 * 60e3, 'one 44-minute episode can\'t be 152 minutes');
  recordFile({ videoId: 'tt106:1:3', metaId: 'tt106', resolution: 1080, seconds: 152.5 * 60, covers: ['tt106:1:3', 'tt106:1:4'] });
  assert.ok(await maxItemLength(item, ch) > 152.5 * 60e3, 'two can');
  const now = Date.now();
  await buildChannel(ch.id, { now });
  const row = store.epgRange(ch.id, now - HOUR, Infinity).find((r) => epNo(r) === 3);
  assert.equal(row.end - row.start, 152.5 * 60e3);
  const fixed = await repairGuide({ now });
  assert.ok(!fixed.some((f) => /Daybreak/.test(f)), fixed.join('\n'));
});
