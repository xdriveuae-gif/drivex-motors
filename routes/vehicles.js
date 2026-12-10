'use strict';

/**
 * Public vehicle JSON API  (mounted at /api)
 *   GET /api/vehicles              → search / filter / sort / paginate
 *   GET /api/vehicles/:id           → single vehicle + images + features
 *   GET /api/vehicles/:id/images    → just the photo list (does NOT count a view)
 *   GET /api/filters                → distinct values to populate filter UI
 *
 * All inventory data comes from SQLite — nothing is hard-coded.
 */

const express = require('express');
const db = require('../database/db');
const { parseFeatures } = require('../utils/helpers');
const { matchVehicleIds, idsClause } = require('../utils/search');

const router = express.Router();

const PRIMARY_IMAGE_SQL = `
  (SELECT file_path FROM vehicle_images
    WHERE vehicle_id = v.id
    ORDER BY is_primary DESC, sort_order ASC, id ASC
    LIMIT 1) AS primary_image`;

const SORT_MAP = {
  newest: 'v.created_at DESC, v.id DESC',
  oldest: 'v.created_at ASC, v.id ASC',
  title_asc: 'v.title COLLATE NOCASE ASC',
  title_desc: 'v.title COLLATE NOCASE DESC',
  price_asc: 'v.price ASC',
  price_desc: 'v.price DESC',
  mileage_asc: 'v.mileage ASC',
  mileage_desc: 'v.mileage DESC',
  year_desc: 'v.year DESC, v.title COLLATE NOCASE ASC',
  year_asc: 'v.year ASC, v.title COLLATE NOCASE ASC',
  views_desc: 'v.views DESC'
};

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

// node-sqlite3-wasm's Node VFS takes ONE exclusive lock directory for every
// access to the database file, read included (see database/db.js). The
// deploy pipeline's `npm run build` step opens this same file for several
// seconds on every deploy, so a real visitor's request landing in that
// window can otherwise throw "database is locked" and surface as a broken
// page — this is what customers were hitting. Retries with setTimeout (never
// a blocking sleep) so a retry here never freezes the server for anyone else
// waiting on a different request while it backs off.
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function withDbRetry(fn, { attempts = 4, delayMs = 150 } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      if (!/locked|busy/i.test(e.message || '') || i === attempts) throw e;
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

/* ───────────── GET /api/vehicles ───────────── */
router.get('/vehicles', async (req, res, next) => {
  try {
  const q = (req.query.q || '').trim();
  const where = [];
  const params = [];

  where.push('v.is_published = 1');  // only published cars (hide unpublished)
  if (req.query.sold === '1') where.push('v.is_sold = 1');          // only sold (Sold page)
  else if (req.query.include_sold !== '1') where.push('v.is_sold = 0'); // default: hide sold

  // Smart search: every word, any order, any field, small typos allowed.
  // Published/sold rules above still apply, so customers only see public cars.
  if (q) {
    const ids = await withDbRetry(() => matchVehicleIds(db, q, { withDescription: true }));
    if (ids) where.push(idsClause(ids));
  }

  const exact = { make: 'v.make', model: 'v.model', fuel_type: 'v.fuel_type', body_type: 'v.body_type', transmission: 'v.transmission' };
  for (const [param, col] of Object.entries(exact)) {
    if (req.query[param]) {
      where.push(`${col} = ?`);
      params.push(String(req.query[param]));
    }
  }

  const ranges = [
    ['year_min', 'v.year >= ?'],
    ['year_max', 'v.year <= ?'],
    ['price_min', 'v.price >= ?'],
    ['price_max', 'v.price <= ?'],
    ['mileage_max', 'v.mileage <= ?']
  ];
  for (const [param, clause] of ranges) {
    if (req.query[param] !== undefined && req.query[param] !== '') {
      const n = parseInt(req.query[param], 10);
      if (!Number.isNaN(n)) {
        where.push(clause);
        params.push(n);
      }
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderSql = SORT_MAP[req.query.sort] || SORT_MAP.newest;

  const page = clampInt(req.query.page, 1, 100000, 1);
  const limit = clampInt(req.query.limit, 1, 48, 12);
  const offset = (page - 1) * limit;

  const total = await withDbRetry(() => db.prepare(`SELECT COUNT(*) AS n FROM vehicles v ${whereSql}`).get(...params).n);

  const rows = await withDbRetry(() => db
    .prepare(
      `SELECT v.id, v.title, v.make, v.model, v.year, v.price, v.mileage,
              v.engine, v.transmission, v.fuel_type, v.body_type, v.color,
              v.is_sold, v.is_reserved, v.is_coming_soon, v.created_at, ${PRIMARY_IMAGE_SQL}
         FROM vehicles v
         ${whereSql}
         ORDER BY ${orderSql}
         LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset));

  res.json({
    data: rows,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    }
  });
  } catch (e) { next(e); }
});

/* ───────────── GET /api/filters ───────────── */
router.get('/filters', async (_req, res, next) => {
  try {
  const onlyAvailable = 'WHERE is_sold = 0 AND is_published = 1';
  const col = (name) => withDbRetry(() => db
      .prepare(`SELECT DISTINCT ${name} AS v FROM vehicles ${onlyAvailable} AND ${name} IS NOT NULL AND ${name} <> '' ORDER BY ${name}`)
      .all()
      .map((r) => r.v));

  const makeModelRows = await withDbRetry(() => db
    .prepare(`SELECT DISTINCT make, model FROM vehicles ${onlyAvailable} ORDER BY make, model`)
    .all());
  const modelsByMake = {};
  for (const { make, model } of makeModelRows) {
    (modelsByMake[make] = modelsByMake[make] || []).push(model);
  }

  const bounds = await withDbRetry(() => db
    .prepare(
      `SELECT MIN(year) AS yearMin, MAX(year) AS yearMax,
              MIN(price) AS priceMin, MAX(price) AS priceMax,
              MAX(mileage) AS mileageMax
         FROM vehicles ${onlyAvailable}`
    )
    .get());

  res.json({
    makes: await col('make'),
    modelsByMake,
    bodyTypes: await col('body_type'),
    fuelTypes: await col('fuel_type'),
    transmissions: await col('transmission'),
    yearMin: bounds.yearMin || 1990,
    yearMax: bounds.yearMax || new Date().getFullYear(),
    priceMin: bounds.priceMin || 0,
    priceMax: bounds.priceMax || 0,
    mileageMax: bounds.mileageMax || 0
  });
  } catch (e) { next(e); }
});

/* ───────────── GET /api/vehicles/:id ───────────── */
router.get('/vehicles/:id', async (req, res, next) => {
  try {
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid vehicle id.' });

  const vehicle = await withDbRetry(() => db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id));
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found.' });

  // Count a view (best-effort, non-blocking for the response shape) — swallow
  // failure outright rather than retry-then-fail-the-page over a metric.
  try { db.prepare('UPDATE vehicles SET views = views + 1 WHERE id = ?').run(id); } catch (e) { /* ignore */ }

  const images = await withDbRetry(() => db
    .prepare(
      `SELECT id, file_path, is_primary, sort_order
         FROM vehicle_images WHERE vehicle_id = ?
        ORDER BY is_primary DESC, sort_order ASC, id ASC`
    )
    .all(id));

  res.json({
    ...vehicle,
    features: parseFeatures(vehicle.features),
    images: images.length
      ? images
      : [{ id: 0, file_path: '/images/placeholders/car-a.svg', is_primary: 1, sort_order: 0 }]
  });
  } catch (e) { next(e); }
});

/* ─────────── GET /api/vehicles/:id/images (no view count) ─────────── */
// Used by the vehicle-card hover gallery on Home/Inventory/Sold — deliberately
// separate from GET /api/vehicles/:id so hovering never inflates listing views.
router.get('/vehicles/:id/images', async (req, res, next) => {
  try {
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid vehicle id.' });

  const images = await withDbRetry(() => db
    .prepare(
      `SELECT file_path FROM vehicle_images
        WHERE vehicle_id = ?
        ORDER BY is_primary DESC, sort_order ASC, id ASC`
    )
    .all(id));

  res.json({ images: images.map((r) => r.file_path) });
  } catch (e) { next(e); }
});

module.exports = router;
