// Is a release really the title we asked for? Stream addons sometimes answer one show's id with a sibling
// show's files (Comet hands out "Star.Wars.The.Clone.Wars.S01E05" for the 2003 "Star Wars: Clone Wars"). We
// read the title off the release name and drop it when it names another title the server knows about.

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|mov|wmv)$/i;
// Where the title part of a release name ends: episode numbers, quality and source tags.
const STOP = /^(?:s\d{1,2}(?:e\d{1,3})*|\d{1,2}x\d{2,3}|seasons?|complete|episodes?|\d{3,4}[pi]|4k|uhd|bluray|bdrip|brrip|hdrip|webrip|webdl|web|hdtv|dvdrip|dvd|remux|[xh]26[45]|hevc|avc|proper|repack|multi|dual)$/i;
const YEAR = /^(19\d{2}|20\d{2})$/;

/** Lower case, no accents or punctuation, "&" as "and", no leading "the". */
export function normalizeTitle(s) {
  return String(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/^(?:the|das) /, '');
}

// A release may use a localized episode title without an ISO language tag. Require multiple German
// markers, including at least one fairly distinctive word, to avoid treating an English title as German.
const GERMAN_WORDS = new Set([
  'ein', 'eine', 'einer', 'eines', 'einem', 'einen',
  'der', 'die', 'das', 'den', 'dem', 'des', 'und', 'ist', 'sind', 'war', 'waren',
  'wird', 'werden', 'mit', 'für', 'von', 'zu', 'zum', 'zur', 'im', 'am', 'an',
  'auf', 'aus', 'bei', 'nach', 'vor', 'über', 'unter', 'durch', 'nicht', 'kein',
  'keine', 'keinen', 'keinem', 'keiner', 'aber', 'auch', 'nur', 'noch', 'schon',
  'haben', 'hat', 'kann', 'muss', 'macht', 'machen', 'geht', 'kommt', 'sagt',
  'teil', 'folge', 'freundschaft', 'lektion', 'stinker', 'mädchen', 'straße',
  'sucht', 'rettet', 'jagt', 'abenteuer', 'gewinnt', 'verloren', 'geheimnis',
  'liebe', 'kleine', 'große'
]);
const DISTINCTIVE_GERMAN_WORDS = new Set([
  'macht', 'teil', 'folge', 'freundschaft', 'lektion', 'stinker', 'mädchen',
  'straße', 'sucht', 'rettet', 'jagt', 'abenteuer', 'gewinnt', 'verloren',
  'geheimnis', 'liebe', 'kleine', 'große'
]);

/** True when a filename contains enough German-language evidence to hint at German audio. */
export function hasGermanLanguageHint(text) {
  const words = String(text || '').toLocaleLowerCase('de').match(/[\p{L}]+/gu) || [];
  const matches = new Set(words.filter((word) => GERMAN_WORDS.has(word)));
  const distinctive = words.some((word) =>
    DISTINCTIVE_GERMAN_WORDS.has(word) || /[äöüß]/i.test(word)
  );
  return matches.size >= 2 && distinctive;
}

/** The title (and year, when it carries one) at the start of a release or file name, or null. */
export function parseReleaseTitle(text) {
  const clean = String(text).trim().replace(VIDEO_EXT, '')
    .replace(/^[^\p{L}\p{N}([]+/u, '') // Comet's "📄 " and the like
    .replace(/^(?:\[[^\]]*\]\s*)+/, '') // leading [group] tags
    .replace(/[._-]+/g, ' ');
  const kept = [];
  let year = null;
  for (const tok of clean.split(/\s+/).filter(Boolean)) {
    if (/^[([]/.test(tok)) {
      const y = tok.match(/^[([]\s*(19\d{2}|20\d{2})/);
      if (y) year = Number(y[1]);
      break;
    }
    if (STOP.test(tok)) break;
    kept.push(tok);
  }
  // "Heat 1995 1080p": a year right before the tags is the release year, not part of the name ("1917" alone is).
  if (year == null && kept.length > 1 && YEAR.test(kept[kept.length - 1])) year = Number(kept.pop());
  const name = normalizeTitle(kept.join(' '));
  return name && (/\p{L}/u.test(name) || /^(?:19|20)\d{2}$/.test(name)) ? { name, year } : null;
}

/** The release name to judge a stream by: its file name when it has one, else the first line that names a file, else the torrent name. */
export function streamReleaseTitle(stream) {
  const filename = stream.behaviorHints?.filename;
  const lines = [stream.title, stream.description].filter(Boolean).join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const files = lines.filter((line) => VIDEO_EXT.test(line));
  const episodeOnly = /^(?:s\d{1,2}(?:e\d{1,3})*|\d{1,2}x\d{2,3})(?:\b|[ ._-])/i;

  if (filename) {
    const parsed = parseReleaseTitle(filename);
    if (parsed) return parsed;
    // Some addons expose only "S01E01 Episode name" as the selected filename. In that case the
    // torrent title is the only place that contains the series name. A numeric file like "1.mp4"
    // is not enough evidence to fall back to the pack/torrent title.
    if (!episodeOnly.test(filename)) return null;
  }

  if (files.length) {
    for (const file of files) {
      const parsed = parseReleaseTitle(file);
      if (parsed) return parsed;
    }
    // Episode-only filenames can fall back to the pack title; generic/unreadable file names cannot.
    if (!files.some((file) => episodeOnly.test(file))) return null;
  }
  return lines.length ? parseReleaseTitle(lines[0]) : null;
}

/** "2003–2005" -> [2003, 2005]; "2023–" -> [2023, this year]; "1995" -> [1995, 1995]. */
export function yearRange(releaseInfo) {
  const m = String(releaseInfo || '').match(/(\d{4})(?:\s*[–-]\s*(\d{4})?)?/);
  if (!m) return null;
  const start = Number(m[1]);
  const open = m[0].length > 4 && !m[2];
  return [start, m[2] ? Number(m[2]) : open ? new Date().getFullYear() : start];
}

/**
 * True when a stream's release names another known title rather than this one.
 * own: { id, names: [normalized names], years: [start, end] | null }
 * known: Map(normalized name -> Set of title ids) of every title the server plays.
 */
function compactTitle(name) { return String(name || '').replace(/[^\p{L}\p{N}]/gu, ''); }

export function namesOtherTitle(stream, own, known) {
  const rt = streamReleaseTitle(stream);
  if (!rt) return false;

  // Some catalogs write MacGyver while release sites write Mac Gyver.
  const compact = compactTitle(rt.name);
  const ids = [...known.entries()].filter(([name]) => compactTitle(name) === compact).flatMap(([, set]) => [...set]);
  const elsewhere = ids.some((id) => id !== own.id);

  // Same name as ours. A namesake can still be told apart by the year.
  if (own.names.some((name) => compactTitle(name) === compact)) {
    if (!elsewhere || rt.year == null || !own.years) return false;
    return rt.year < own.years[0] - 1 || rt.year > own.years[1];
  }

  // A known different title is always rejected.
  if (elsewhere) return true;

  // A title in a different writing system cannot safely be called unrelated from its spelling alone.
  // Known aliases have already been checked above; keep an unknown non-Latin title rather than rejecting it.
  if ([...rt.name].some((char) => char.codePointAt(0) > 127)) return false;

  // Also reject clearly unrelated Latin-script release titles, even if they are not
  // present in the server's known-title database.
  // Allow either title to contain the other, since EPG titles may include
  // season/episode and episode-name suffixes.
  const matchesOwn = own.names.some((name) =>
    name && (
      compactTitle(rt.name) === compactTitle(name) ||
      rt.name === name ||
      rt.name.startsWith(name + ' ') ||
      name.startsWith(rt.name + ' ')
    )
  );

  return !matchesOwn;
}
