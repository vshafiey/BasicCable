import { execFile } from 'node:child_process';
import { config } from './config.js';

export function headerArgs(headers) {
  if (!headers || !Object.keys(headers).length) return [];
  return ['-headers', Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')];
}

/** "00:31:27.928000000" (Matroska's per-track DURATION tag) in seconds; null when it isn't one. */
function clockSeconds(t) {
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(t ?? '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

function trackSeconds(s) {
  const tag = Object.entries(s.tags || {}).find(([k]) => /^duration(-|$)/i.test(k))?.[1];
  return Number(s.duration) || clockSeconds(tag);
}

/**
 * How long a file plays. The container's length, unless it runs well past every picture and sound track: a
 * subtitle track with a broken length tag stretches it (a Peacock release of The Office claimed 1193 hours
 * for a 31-minute episode, from its subtitle track alone). Then the longest picture or sound track counts.
 */
export function mediaDuration(format, streams) {
  const total = Number(format?.duration) || null;
  const tracks = (streams || []).filter((s) => s.codec_type === 'video' || s.codec_type === 'audio').map(trackSeconds).filter((n) => n > 0);
  if (!tracks.length) return total;
  const longest = Math.max(...tracks);
  return total && total <= longest + 60 ? total : longest;
}

/** ffprobe a remote file: duration plus its tracks. Also our "does this debrid link work" check. */
export function probe(url, headers) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-rw_timeout', '20000000', ...headerArgs(headers), url];
    execFile(config.ffprobe, args, { timeout: 30000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(stdout);
        const streams = j.streams || [];
        if (!streams.some((s) => s.codec_type === 'video')) return resolve(null);
        const duration = mediaDuration(j.format, streams);
        const size = Number(j.format?.size);
        // A corrected length means the container's bit rate was worked out from the wrong one as well.
        const bitrate = duration !== (Number(j.format?.duration) || null) && size && duration
          ? size * 8 / duration
          : Number(j.format?.bit_rate) || (size && duration ? size * 8 / duration : null);
        resolve({
          container: j.format?.format_name || '',
          duration,
          bitrate,
          video: streams.find((s) => s.codec_type === 'video'),
          audio: streams.filter((s) => s.codec_type === 'audio'),
          subtitles: streams.filter((s) => s.codec_type === 'subtitle'),
        });
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * Longest stretch without a keyframe in a packet listing ("pts_time,dts_time,flags" per line, as ffprobe's csv
 * writer prints it; "K" in the flags marks a keyframe). Seconds, or null when there is nothing to measure.
 * The tail after the last keyframe counts too: a keyframe that hasn't come yet is already a long gap.
 */
export function gapFromPackets(csv) {
  const keys = [];
  let first = Infinity, last = -Infinity;
  for (const line of String(csv ?? '').split('\n')) {
    const [pts, dts, flags = ''] = line.trim().split(',');
    const t = Number(/^-?\d/.test(pts) ? pts : dts);
    if (!Number.isFinite(t)) continue;
    first = Math.min(first, t);
    last = Math.max(last, t);
    if (flags.includes('K')) keys.push(t);
  }
  if (!Number.isFinite(last) || last <= first) return null;
  if (!keys.length) return last - first;
  keys.sort((a, b) => a - b);
  let gap = last - keys[keys.length - 1];
  for (let i = 1; i < keys.length; i++) gap = Math.max(gap, keys[i] - keys[i - 1]);
  return gap;
}

/**
 * How far apart the video's keyframes are, sampled over `seconds` of the file starting `from` seconds in.
 * Reads packet headers only (nothing is decoded). Null when it can't be told (then nothing is held against it).
 */
export function keyframeGap(url, headers, { from = 0, seconds = 60 } = {}) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'csv=p=0',
      '-read_intervals', `${Math.round(from)}%+${Math.round(seconds)}`, '-rw_timeout', '20000000', ...headerArgs(headers), url];
    execFile(config.ffprobe, args, { timeout: 45000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(gapFromPackets(stdout));
    });
  });
}

/** Normalize common language names, ISO codes and German flag to one language code. */
export function normalizeAudioLanguage(language, title = '') {
  const value = `${language || ''} ${title || ''}`.toLowerCase();
  if (/🇩🇪|(?:^|[^a-z])(?:deu|ger|de|german|deutsch)(?:$|[^a-z])/.test(value)) return 'deu';
  if (!language || language.toLowerCase() === 'und') return '?';
  return language.toLowerCase();
}

/** Languages of a file's audio tracks, normalized to language codes. */
export function audioLanguages(audio) {
  return (audio || []).map((s) =>
    normalizeAudioLanguage(s.tags?.language, s.tags?.title)
  );
}

/** Does the file have an audio track in the requested language? */
export function hasAudioLanguage(audio, lang) {
  if (!audio?.length) return true;
  const want = normalizeAudioLanguage(lang);
  return audioLanguages(audio).some((l) =>
    l === '?' || l === want || l.startsWith(want.slice(0, 2))
  );
}
