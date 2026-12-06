// Getting a stream ready before anyone tunes in: ask the stream addons, rank the results and probe the
// winner ahead of time, so tuning in only has to start ffmpeg.

import { store } from './db.js';
import { log } from './config.js';
import { findStreams, forgetStream } from './picker.js';
import { hasGermanLanguageHint } from './titlematch.js';
import { probe, keyframeGap, hasAudioLanguage, audioLanguages } from './probe.js';
import { subtitlePlan, isEnglish } from './subtitles.js';
import { extendItem, replaceItem, retimeFrom, markUnplayable, isUnplayable, maxItemLength, itemLabel, contentMinutes } from './scheduler.js';
import { breakAllowance } from './commercials.js';
import { lastAiredBefore, noRepeatDays } from './history.js';
import { getMeta, playableEpisodes } from './metadata.js';
import { fileNameOf, coveredEpisodes, recordFile, fileFact } from './lengths.js';

const READY_MS = 2 * 3600 * 1000; // debrid links stay valid for hours; re-check after this
const RETRY_MS = 5 * 60 * 1000; // after finding nothing playable, wait before asking the addons again
const FIT_TOLERANCE_MS = 5000; // guide slots within this of the real length are left alone
const SUBTITLE_LOOKS = 2; // more releases probed when the first one has no English subtitles (or sparse keyframes)
// Prefer releases whose keyframes are at most this many seconds apart (0 = don't check). Copied video can only be
// cut at keyframes, so a release with sparser ones makes long segments. Playout's own limit is 12s.
const KEYFRAME_MAX_GAP = Number(process.env.KEYFRAME_MAX_GAP) || 0;
// Files at disc-like bit rates (remuxes) have short GOPs by spec; sampling them would mean reading a lot of data.
const KEYFRAME_SKIP_BITRATE = 20e6;
// A release whose name promises the language (".RUS.ENG.") but whose file has no audio track in it is skipped.
// With AUDIO_LANGUAGE_STRICT=1 an item with no such release at all counts as unplayable (another episode takes
// its place); otherwise the best of the wrong-language releases still plays, as before.
const AUDIO_STRICT = /^(1|true|yes)$/i.test(process.env.AUDIO_LANGUAGE_STRICT || '');
const MAX_LOOKED_AT = Number(process.env.RELEASES_TO_CHECK) || 5; // releases probed per item at most

// Releases the ranking puts on a par: same preferred words, resolution, HDR and debrid-cached flag (only the
// addon's order differs). An uncached release is never probed just for its subtitles: that can start a download.
const sameTier = (a, b) => a.score.slice(0, 5).every((v, k) => v === b.score[k]);

const ready = new Map(); // `${channelId}|${video_id}` -> { at, cand, info } or { at, failed: true }
const inflight = new Map(); // same key -> Promise while a lookup is running

const keyOf = (item, channel) => `${channel.id}|${item.video_id}`;

function fresh(entry) {
  return entry && Date.now() - entry.at < (entry.failed ? RETRY_MS : READY_MS);
}

/** { ok, gap }: are this release's keyframes close enough to copy? Unknown counts as fine. */
async function keyframeCheck(cand, info, gapFn) {
  if (!KEYFRAME_MAX_GAP || info.bitrate > KEYFRAME_SKIP_BITRATE) return { ok: true };
  const gap = await gapFn(cand.url, cand.headers, { from: info.duration > 600 ? 120 : 0 });
  return gap == null ? { ok: true } : { ok: gap <= KEYFRAME_MAX_GAP, gap };
}

/**
 * The first candidate that probes, unless it has no English subtitles or its keyframes are too far apart:
 * then look a little further among equally ranked releases for one that has both. If none does, a release with
 * close keyframes wins over one with subtitles; if none has those either, the best-ranked one is kept as it is.
 * Null when none plays.
 */
export async function pickPlayable(candidates, item, channel, probeFn = probe, gapFn = keyframeGap) {
  const subs = channel.options?.subtitles || 'auto';
  let first = null; // the best-ranked release that plays
  let firstGop = null; // the best-ranked one whose keyframes are close enough
  let wrongLanguage = null; // non-English language, only allowed when strict mode is off
  let englishFallback = null; // best-ranked English release if the wanted language is unavailable
  let germanFallback = null; // best-ranked German release for English channels when English is unavailable
  let unknownAudioFallback = null; // audio exists, but its language tag is missing or undetermined
  let languageHintFallback = null; // untagged audio in a file whose name strongly suggests the wanted language
  let looked = 0;
  for (const cand of candidates.slice(0, MAX_LOOKED_AT)) {
    if (first && (looked++ >= SUBTITLE_LOOKS || !sameTier(cand, first.cand))) break;
    const info = await probeFn(cand.url, cand.headers);
    if (!info) {
      log.info(`channel ${channel.number}: stream did not probe, trying next (${cand.label.slice(0, 80)})`);
      forgetStream(item, channel, cand.url);
      continue;
    }
    if (info.duration && info.duration < 90 && item.end - item.start > 5 * 60000) {
      // Debrid "downloading" placeholder clips are short; skip them.
      forgetStream(item, channel, cand.url);
      continue;
    }
    const prepared = { at: Date.now(), cand, info };
    const wantLang = channel.options?.audioLanguage || 'eng';
    const langs = audioLanguages(info.audio);
    const wanted = String(wantLang).toLowerCase();
    const hasWanted = langs.some((l) =>
      l !== '?' && (l === wanted || l.startsWith(wanted.slice(0, 2)))
    );

    if (!hasWanted) {
      const hasEnglish = langs.some((l) =>
        l === 'eng' || l === 'en' || l.startsWith('en')
      );
      const hasGerman = langs.some((l) =>
        l === 'deu' || l === 'ger' || l === 'de' || l.startsWith('de-')
      );

      const untaggedAudio = langs.length > 0 && langs.every((l) => l === '?');
      const wantedGerman = ['de', 'deu', 'ger'].includes(wanted);
      const germanFilename = hasGermanLanguageHint(cand.label);
      if (wantedGerman && untaggedAudio && germanFilename) {
        languageHintFallback ??= prepared;
        log.info(`channel ${channel.number}: ${itemLabel(item)}: untagged audio, German filename hint (${cand.label.slice(0, 80)})`);
      } else if (untaggedAudio) {
        unknownAudioFallback ??= prepared;
        log.info(`channel ${channel.number}: ${itemLabel(item)}: audio language is untagged; keeping it as a last-resort fallback (${cand.label.slice(0, 80)})`);
      } else if (hasEnglish) {
        englishFallback ??= prepared;
        log.info(`channel ${channel.number}: ${itemLabel(item)}: no "${wantLang}" audio track; English fallback available (${cand.label.slice(0, 80)})`);
      } else if (wanted === 'eng' && hasGerman) {
        germanFallback ??= prepared;
        log.info(`channel ${channel.number}: ${itemLabel(item)}: no English audio track; German fallback available (${cand.label.slice(0, 80)})`);
      } else {
        log.info(`channel ${channel.number}: ${itemLabel(item)}: no "${wantLang}" or allowed fallback audio track, only ${langs.join('/')}; trying next (${cand.label.slice(0, 80)})`);
        wrongLanguage ??= prepared;
      }
      continue;
    }
    // Only a track tagged English counts: an unlabelled one in, say, a Russian release is likely Russian.
    const plan = subs !== 'off' && subtitlePlan(info.subtitles, subs);
    const hasSubs = subs === 'off' || !!(plan && isEnglish(plan.stream));
    const gop = await keyframeCheck(cand, info, gapFn);
    if (!gop.ok) {
      info.sparseKeyframes = Math.round(gop.gap);
      log.info(`channel ${channel.number}: ${itemLabel(item)}: keyframes up to ${info.sparseKeyframes}s apart (${cand.label.slice(0, 80)})`);
    }
    if (hasSubs && gop.ok) {
      if (first) log.info(`channel ${channel.number}: ${itemLabel(item)}: using a release with ${subs === 'off' ? 'closer keyframes' : 'subtitles and close keyframes'} (${cand.label.slice(0, 80)})`);
      return prepared;
    }
    first ??= prepared;
    if (gop.ok) firstGop ??= prepared;
  }
  if (!first && languageHintFallback) {
    log.warn(`channel ${channel.number}: ${itemLabel(item)}: no confirmed German audio tag; using the best release with a German filename hint`);
    return languageHintFallback;
  }
  if (!first && englishFallback) {
    log.warn(`channel ${channel.number}: ${itemLabel(item)}: no release with "${channel.options?.audioLanguage || 'eng'}" audio; using English fallback`);
    return englishFallback;
  }
  if (!first && germanFallback) {
    log.warn(`channel ${channel.number}: ${itemLabel(item)}: no English release; using German audio fallback`);
    return germanFallback;
  }
  if (!first && unknownAudioFallback) {
    log.warn(`channel ${channel.number}: ${itemLabel(item)}: no confirmed allowed audio language; using a release with untagged audio`);
    return unknownAudioFallback;
  }
  if (!first && wrongLanguage && !AUDIO_STRICT) {
    log.warn(`channel ${channel.number}: ${itemLabel(item)}: no release with the wanted audio language; playing the best one anyway`);
    return wrongLanguage;
  }
  const pick = firstGop ?? first;
  if (pick?.info.sparseKeyframes) {
    log.info(`channel ${channel.number}: ${itemLabel(item)}: no release with keyframes within ${KEYFRAME_MAX_GAP}s; keeping ${pick.cand.label.slice(0, 80)}`);
  } else if (pick && pick !== first) {
    log.info(`channel ${channel.number}: ${itemLabel(item)}: using a release with close keyframes (${pick.cand.label.slice(0, 80)})`);
  }
  return pick;
}

/**
 * The stream to play for a guide item: the best-ranked candidate that actually probes, with its probe
 * result. Cached, and shared between the background prefetcher and a viewer tuning in at the same moment.
 * Resolves to null when nothing playable was found.
 */
export function prepareStream(item, channel) {
  const key = keyOf(item, channel);
  const hit = ready.get(key);
  if (fresh(hit)) return Promise.resolve(hit.failed ? null : hit);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const prepared = await pickPlayable(await findStreams(item, channel), item, channel);
    if (prepared) {
      ready.set(key, prepared);
      return prepared;
    }
    ready.set(key, { at: Date.now(), failed: true });
    return null;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

/** A stream known to work (saved before a restart): use it without asking the addons or probing again. */
export function seedPrepared(item, channel, { cand, info }) {
  const key = keyOf(item, channel);
  if (!fresh(ready.get(key))) ready.set(key, { at: Date.now(), cand, info, restored: true });
  return ready.get(key);
}

/** A prepared stream failed to play: forget it so the next call picks another candidate. */
export function dropPrepared(item, channel, url) {
  const key = keyOf(item, channel);
  if (ready.get(key)?.cand?.url === url) ready.delete(key);
  forgetStream(item, channel, url);
}

/** Channel settings changed: what was picked before may no longer be what would be picked now. */
export function clearPrepared(channelId = null) {
  for (const key of ready.keys()) if (channelId == null || key.startsWith(`${channelId}|`)) ready.delete(key);
}

export function preparedFor(item, channel) {
  const hit = ready.get(keyOf(item, channel));
  return fresh(hit) && !hit.failed ? hit : null;
}

/** The episodes a release's file holds when it is several in one, from its file name; null for one episode. */
async function heldEpisodes(item, cand) {
  const name = item.type === 'series' && fileNameOf(cand);
  if (!name) return null;
  try {
    return coveredEpisodes(item, name, playableEpisodes(await getMeta(item.type, item.meta_id), { includeSpecials: true }));
  } catch {
    return null;
  }
}

/**
 * Fit the guide to the file picked for an item, and remember the file for planning later.
 * - Its real length, to the second, is learned for the episode, so it is planned that way next time.
 * - A longer file (extended cuts such as The Office "Superfan" episodes) gets room instead of being cut off,
 *   and the rest of the guide moves back; a shorter one brings the rest forward. Only items that haven't
 *   started yet, except that on air a longer file still gets room.
 * - A file holding several episodes ("S07E25E26 Endgame") is recorded as all of them: the guide gives it the
 *   time and drops the episodes it already holds from what follows. A later episode whose file starts with an
 *   earlier one isn't played under its own name; that slot is planned again.
 */
export async function fitGuideToFile(item, channel, prep, { onAir = false } = {}) {
  const info = prep?.info || {};
  if (!info.duration || (!onAir && item.start <= Date.now())) return;
  const scheduled = item.end - item.start;
  // The file plus the commercial break that follows it, to the second: the guide shows what will really air.
  const actual = Math.ceil(info.duration + breakAllowance(channel)) * 1000;
  const held = await heldEpisodes(item, prep.cand);
  const before = fileFact(item.video_id, channel.resolution);
  const regrouped = JSON.stringify(before?.covers ?? null) !== JSON.stringify(held);
  if (actual > scheduled && actual > await maxItemLength(item, channel, held?.length || 1)) {
    log.info(`channel ${channel.number}: ${itemLabel(item)} reports ${Math.round(actual / 60000)} min, far past its usual runtime; ` +
      'keeping its guide slot');
    return;
  }
  // A much shorter file is taken at its word: half-length episodes are common (The Fairly OddParents, Phineas
  // and Ferb), and debrid placeholder clips were already turned away when the stream was prepared.
  recordFile({ videoId: item.video_id, metaId: item.meta_id, resolution: channel.resolution, seconds: info.duration, covers: held });
  if (held) {
    log.info(`channel ${channel.number}: ${itemLabel(item)} is one file of ${held.length} episodes ` +
      `(${(info.duration / 60).toFixed(0)} min, ${fileNameOf(prep.cand)})`);
  }

  if (held && held[0] !== item.video_id && !onAir) {
    // Part 2 whose file opens with part 1: plan this slot again. The planner now airs the whole file as part 1
    // (wherever that fits) and never part 2 on its own.
    await replaceItem(channel.id, item.id);
    const swapped = store.get('SELECT * FROM epg WHERE channel_id = ? AND start = ?', channel.id, item.start);
    log.info(`channel ${channel.number}: ${itemLabel(item)} is the second half of a combined file; ` +
      (swapped ? `scheduled ${itemLabel(swapped)} instead` : 'nothing to put in its place'));
    return;
  }
  if (regrouped) {
    const title = await episodeTitles(item, held);
    if (title != null) store.run('UPDATE epg SET episode_title = ? WHERE id = ?', title, item.id);
  }

  let replanned = false;
  // On air, only make room for a longer file; a shorter one is caught when the next program starts.
  if (Math.abs(actual - scheduled) >= FIT_TOLERANCE_MS && !(onAir && actual < scheduled)) {
    const newEnd = item.start + actual;
    const next = store.epgAfter(channel.id, item.start);
    let moved = next && next.start === item.end ? await retimeFrom(channel.id, next.id, newEnd) : false;
    // Longer, and the shift would run into a time slot (or nothing follows yet): replan after it instead.
    if (moved !== true && actual > scheduled && !onAir) replanned = moved = await extendItem(channel.id, item.id, newEnd);
    if (moved === true) {
      log.info(`channel ${channel.number}: ${itemLabel(item)} runs ${(actual / 60000).toFixed(1)} min, ` +
        `${actual > scheduled ? 'lengthened' : 'shortened'} its guide slot from ${(scheduled / 60000).toFixed(1)} min`);
    }
  }
  // What it holds changed: plan what follows again, so the episodes it now holds don't air again after it, or
  // the ones it no longer holds get their turn. (Extending already replanned everything after it.)
  if (regrouped && replanned !== true) {
    const next = store.epgAfter(channel.id, item.start);
    if (next && next.start > Date.now()) await replaceItem(channel.id, next.id);
  }
}

/** The guide's episode title for an item whose file holds `held` (or just its own episode when null). */
async function episodeTitles(item, held) {
  try {
    const eps = playableEpisodes(await getMeta(item.type, item.meta_id), { includeSpecials: true });
    const ids = held || [item.video_id];
    const titles = eps.filter((e) => ids.includes(e.id)).map((e) => e.title);
    return titles.length ? titles.join(' / ') : null;
  } catch {
    return null;
  }
}

// Space addon lookups out by a random 3-30 s so a batch of channels doesn't trip addon rate limits.
// Applies across ticks; a viewer tuning in never waits for it.
const STAGGER_MIN_MS = 3000;
const STAGGER_MAX_MS = 30000;
export const staggerDelay = (rand = Math.random()) => Math.round(STAGGER_MIN_MS + rand * (STAGGER_MAX_MS - STAGGER_MIN_MS));
let nextLookupAt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DAY = 24 * 3600 * 1000;
const repeatChecked = new Map(); // `${channel}|${video}|${start}` -> when checked
const lineupLength = new Map(); // channel id -> { at, minutes }

/** A channel's total program time, remembered for an hour. */
async function lineupMinutes(channelId) {
  const hit = lineupLength.get(channelId);
  if (hit && Date.now() - hit.at < 3600e3) return hit.minutes;
  const minutes = await contentMinutes(channelId).catch(() => Infinity);
  lineupLength.set(channelId, { at: Date.now(), minutes });
  return minutes;
}

/**
 * The guide is planned up to two days ahead and then moves as programs turn out shorter than planned, so an
 * episode that was outside the channel's no-repeat window when planned can drift inside it. Just before it
 * airs, check again at its real time; if it would now be a rerun, put something else in its place by the
 * channel's usual rules. Returns the replacement, or null when nothing changed. (When everything is a rerun,
 * the planner may put the same program back; each program and time is only checked once.)
 */
export async function avoidRepeat(item, channel) {
  const window = noRepeatDays(channel) * DAY;
  if (!window) return null;
  const key = `${channel.id}|${item.video_id}|${item.start}`;
  if (repeatChecked.has(key)) return null;
  repeatChecked.set(key, Date.now());
  if (repeatChecked.size > 5000) for (const [k, t] of repeatChecked) if (t < Date.now() - DAY) repeatChecked.delete(k);
  const last = lastAiredBefore(channel.id, item.video_id, item.start, window, item.id);
  if (last == null) return null;
  // A lineup shorter than the window reruns by design (oldest first); swapping would only reshuffle it.
  if ((await lineupMinutes(channel.id)) * 60000 < window) return null;
  if (!(await replaceItem(channel.id, item.id))) return null;
  const replacement = store.get('SELECT * FROM epg WHERE channel_id = ? AND start = ?', channel.id, item.start);
  if (replacement?.video_id === item.video_id) return null; // nothing fresher to play: everything is a rerun
  log.info(`channel ${channel.number}: ${itemLabel(item)} aired ${((item.start - last) / 3600000).toFixed(1)}h earlier, inside the ` +
    `${window / DAY}-day no-repeat window; ${replacement ? `scheduled ${itemLabel(replacement)} instead` : 'nothing to put in its place'}`);
  return replacement;
}

/**
 * No addon has a playable stream for this item: put something else in its place, picked by the channel's
 * usual rules (next episode in order, a random one, another title...). Returns the replacement or null.
 */
export async function skipUnplayable(item, channel, { at = Date.now() } = {}) {
  markUnplayable(item.video_id);
  const now = at; // the channel's own position (its stream can run ahead of the wall clock)
  if (!(await replaceItem(channel.id, item.id, { now }))) return null;
  const replacement = item.start > now
    ? store.get('SELECT * FROM epg WHERE channel_id = ? AND start = ?', channel.id, item.start)
    : store.epgAt(channel.id, now);
  log.info(`channel ${channel.number}: no playable stream for ${itemLabel(item)}, ` +
    (replacement ? `${item.start > now ? 'scheduled' : 'switched to'} ${itemLabel(replacement)} instead` : 'and nothing else to put in its place'));
  // The replacement failed recently too: everything on this channel has. Stop here instead of skipping through
  // the whole lineup; the guide stays filled and the next attempt tries again.
  if (replacement && isUnplayable(replacement.video_id)) {
    log.warn(`channel ${channel.number}: every title has failed recently; keeping the guide and retrying rather than skipping on`);
    return null;
  }
  return replacement;
}

let busy = false;

/** Every minute, prepare whatever is on now or starts within the lead time, on every enabled channel. */
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const lead = Number(store.getSettings().prefetchMinutes ?? 10) * 60000;
    if (lead <= 0) return;
    const now = Date.now();
    for (const channel of store.listChannels().filter((c) => c.enabled && !c.options?.utility)) {
      // Upcoming programs only. What's on air is the runner's business: re-checking it here once cut a movie off
      // mid-broadcast when its prepared stream expired and the re-check hit an addon hiccup.
      const items = store.all('SELECT * FROM epg WHERE channel_id = ? AND start > ? AND start <= ? ORDER BY start', channel.id, now, now + lead);
      for (const listed of items) {
        // Follow replacements: when an item has nothing playable, check what took its place right away
        // (after the usual spacing), so a run of bad episodes is skipped in one pass.
        let id = listed.id;
        let followingFallback = false;
        const visited = new Set(); // video IDs already checked in this replacement chain
        while (id) {
          const hit = ready.get(keyOf(listed, channel));
          if (fresh(hit) && visited.size === 0) {
            // Already prepared, usually by a viewer's runner warming up what comes next: fit the guide to it all
            // the same, once, so watched channels learn lengths and spot combined files ahead of air too.
            if (!hit.failed && !hit.fitted) {
              hit.fitted = true;
              await fitGuideToFile(listed, channel, hit);
            }
            break;
          }
          // Keep unrelated lookups apart, but don't add another 3–30s pause between failed titles in the same
          // fallback chain. Those replacements are already being checked serially for one channel.
          const wait = followingFallback ? 0 : nextLookupAt - Date.now();
          if (wait > 0) await sleep(wait);
          // While we waited, a viewer may have prepared it, or the guide may have been replanned.
          const item = store.get('SELECT * FROM epg WHERE id = ?', id);
          if (!item || item.end <= Date.now() || fresh(ready.get(keyOf(item, channel)))) break;
          // Never revisit the same title in this chain. The scheduler marks failed titles unplayable,
          // so this set is also a guard against a replacement cycle without an arbitrary retry limit.
          if (visited.has(item.video_id)) {
            log.warn(`prefetch: channel ${channel.number}: replacement chain returned to an already checked title; stopping`);
            break;
          }
          visited.add(item.video_id);
          // Drifted inside the no-repeat window since it was planned? Swap it before getting its stream.
          const swapped = await avoidRepeat(item, channel);
          if (swapped) { id = swapped.id; continue; }
          const t0 = Date.now();
          let prep = null;
          try {
            prep = await prepareStream(item, channel);
          } catch (e) {
            log.warn(`prefetch: channel ${channel.number}: ${e.message}`);
            break;
          } finally {
            nextLookupAt = Date.now() + staggerDelay();
          }
          if (!prep) {
            id = (await skipUnplayable(item, channel))?.id;
            followingFallback = !!id;
            continue;
          }
          log.info(`prefetch: channel ${channel.number}: ${itemLabel(item)} ready in ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
            `(${prep.info.video?.height || '?'}p, ${prep.info.duration ? Math.round(prep.info.duration / 60) + ' min' : 'unknown length'})`);
          prep.fitted = true;
          await fitGuideToFile(item, channel, prep);
          break;
        }
      }
    }
  } catch (e) {
    log.error('prefetch failed:', e);
  } finally {
    busy = false;
  }
}

export function startPrefetcher() {
  setTimeout(tick, 5000).unref?.();
  setInterval(tick, 60000).unref?.();
}
