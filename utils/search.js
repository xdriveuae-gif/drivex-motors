'use strict';

/**
 * Smart car search, shared by the admin list, the Excel export and the public
 * inventory.
 *
 * Every word typed must be found somewhere in the car, in any order and in any
 * field: year, title, make, model, colour, engine, gearbox, fuel, body type,
 * VIN, price, mileage, features, description, status and listing number.
 * So "2019 Land Rover Discovery SE", "discovery 2019", "landrover",
 * "white lc 2021", "85k", "85,000", "#42" and "sold bmw" all work.
 *
 * If nothing matches exactly, a second pass allows small typos
 * ("discovry", "mercedez"), so a search rarely comes back empty by mistake.
 *
 * The inventory is a few hundred cars at most, so this runs in JavaScript over
 * all rows; the result is a list of ids that the caller adds to its SQL.
 */

// Short forms people type, mapped to what is stored.
const ALIASES = {
  merc: 'mercedes', benz: 'mercedes', mb: 'mercedes', mercedez: 'mercedes',
  chevy: 'chevrolet', vw: 'volkswagen', beemer: 'bmw', bimmer: 'bmw',
  lc: 'land cruiser', landcruiser: 'land cruiser', rr: 'range rover', rangerover: 'range rover',
  lr: 'land rover', landrover: 'land rover', gwagon: 'g class', 'g-wagon': 'g class',
  auto: 'automatic', gas: 'petrol', gasoline: 'petrol', ev: 'electric', '4x4': '4wd',
  grey: 'gray', gray: 'grey', unpublished: 'hidden', unavailable: 'sold'
};

function normalize(s) {
  return String(s == null ? '' : s)
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')    // é -> e
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, '$1')                    // 85,000 -> 85000
    .replace(/[^a-z0-9؀-ۿ#]+/g, ' ')             // punctuation -> space
    .trim()
    .replace(/\s+/g, ' ');
}

function features(v) {
  try { const f = JSON.parse(v.features || '[]'); return Array.isArray(f) ? f.join(' ') : ''; } catch (e) { return String(v.features || ''); }
}

function statusWords(v) {
  const w = [];
  // Words chosen so that none contains another ("unsold" would match "sold").
  if (v.is_sold) w.push('sold'); else w.push('available');
  if (v.is_reserved) w.push('reserved');
  if (v.is_coming_soon) w.push('coming soon');
  if (v.is_published === 0) w.push('hidden draft'); else w.push('published');
  return w.join(' ');
}

// One searchable text per car, plus a copy with no spaces ("landroverdiscovery").
function haystack(v, withDescription) {
  const parts = [
    v.year, v.title, v.make, v.model, v.color, v.engine, v.transmission, v.fuel_type,
    v.body_type, v.vin, v.price, v.mileage, features(v), statusWords(v), 'id' + v.id, '#' + v.id,
    'km aed'
  ];
  if (withDescription) parts.push(v.description);
  const text = normalize(parts.join(' '));
  return { text, compact: text.replace(/\s+/g, ''), words: text.split(' ') };
}

// "85k" -> "85000", "1.2m" -> "1200000"
function expandNumber(t) {
  const m = t.match(/^(\d+(?:\.\d+)?)(k|m)$/);
  if (!m) return null;
  return String(Math.round(parseFloat(m[1]) * (m[2] === 'k' ? 1000 : 1000000)));
}

function tokenVariants(t) {
  const out = new Set([t]);
  if (ALIASES[t]) out.add(ALIASES[t]);
  const n = expandNumber(t);
  if (n) out.add(n);
  if (/^#\d+$/.test(t)) out.add('id' + t.slice(1));
  return [...out];
}

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function tokenMatches(variants, hay, fuzzy) {
  for (const v of variants) {
    // A number matches the start of a number in the car (2019 = year 2019,
    // 85 = price 85000), never the middle (2019 must not match 120190).
    if (/^\d+$/.test(v)) {
      if (hay.words.some((w) => w.startsWith(v))) return true;
      continue;
    }
    // One- or two-letter words ("x5", "se", "lc") only match the start of a
    // word: "x5" must find the BMW X5, not the Lexus "LX 570".
    if (v.length <= 2) {
      if (hay.words.some((w) => w.startsWith(v))) return true;
      continue;
    }
    if (hay.text.includes(v)) return true;
    const c = v.replace(/\s+/g, '');
    if (c && hay.compact.includes(c)) return true;
  }
  if (!fuzzy) return false;
  const t = variants[0];
  if (t.length < 4 || /\d/.test(t)) return false;             // no guessing on short words or anything with a number ("100k")
  const max = t.length >= 7 ? 2 : 1;
  return hay.words.some((w) => w.length >= 3 && editDistance(t, w, max) <= max);
}

/**
 * Returns the ids of matching cars, or null when there is no search text.
 * @param db       the app's db wrapper
 * @param q        what was typed
 * @param options  { withDescription: also search the description text }
 */
function matchVehicleIds(db, q, options = {}) {
  const query = normalize(q);
  if (!query) return null;
  const tokens = query.split(' ');
  const rows = db.prepare(
    `SELECT id, year, title, make, model, color, engine, transmission, fuel_type, body_type, vin,
            price, mileage, features, description, is_sold, is_reserved, is_coming_soon, is_published
       FROM vehicles`
  ).all();
  const hays = rows.map((v) => ({ id: v.id, hay: haystack(v, options.withDescription) }));
  const wholeCompact = query.replace(/\s+/g, '');

  const run = (fuzzy) => hays
    .filter(({ hay }) =>
      (wholeCompact.length >= 4 && hay.compact.includes(wholeCompact)) ||
      tokens.every((t) => tokenMatches(tokenVariants(t), hay, fuzzy)))
    .map(({ id }) => id);

  const exact = run(false);
  if (exact.length) return exact;
  const withTypos = run(true);
  if (withTypos.length) return withTypos;

  // Still nothing: with three or more words, show the closest cars, i.e. the
  // ones matching the most words (at least 60% of them). So "2019 Land Rover
  // Discovery SE" still finds the car if it is stored as "Discovery HSE".
  if (tokens.length < 3) return [];
  const need = Math.ceil(tokens.length * 0.6);
  const scored = hays.map(({ id, hay }) => ({
    id, score: tokens.filter((t) => tokenMatches(tokenVariants(t), hay, true)).length
  }));
  const best = Math.max(0, ...scored.map((s) => s.score));
  if (best < need) return [];
  return scored.filter((s) => s.score === best).map((s) => s.id);
}

// SQL fragment for a list of ids (integers straight from the database).
function idsClause(ids, column = 'v.id') {
  const clean = ids.filter((n) => Number.isInteger(n));
  return clean.length ? `${column} IN (${clean.join(',')})` : '0';
}

module.exports = { matchVehicleIds, idsClause, normalize };
