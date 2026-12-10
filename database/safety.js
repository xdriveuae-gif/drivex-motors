'use strict';

/**
 * Database safety net for node-sqlite3-wasm.
 *
 * That driver has no real cross-process locking (its VFS uses one "<file>.lock"
 * directory), so two live processes on one file corrupt it. This module:
 *   1. refuses to open the DB while another instance of the app is alive
 *      (Hostinger restarts the app on its own, leaving the old worker running),
 *   2. checks integrity at boot and, if the file is malformed, restores the
 *      newest healthy backup or salvages every readable row into a fresh DB,
 *   3. keeps rolling backups so a bad day costs minutes of data, not everything.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Database } = require('node-sqlite3-wasm');

const BACKUP_KEEP = 14;
const BACKUP_EVERY_MS = 6 * 60 * 60 * 1000;
const BACKUP_MIN_GAP_MS = 60 * 60 * 1000;
const TABLES = [
  'admins', 'vehicles', 'vehicle_images', 'contact_messages',
  'vehicle_submissions', 'submission_images'
];

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function waitUntilDead(pid, ms) {
  const end = Date.now() + ms;
  while (isPidAlive(pid) && Date.now() < end) sleepMs(100);
  return !isPidAlive(pid);
}

// Guards against a stale pid file whose number was recycled by an unrelated
// process: only ever signal something that looks like a Node app.
function looksLikeNodeProcess(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
      return /node/i.test(out);
    }
    return /node|server\.js/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
  } catch (e) { return false; }
}

function ensureExclusiveOwnership(ownerPidPath) {
  let ownerPid;
  try { ownerPid = parseInt(fs.readFileSync(ownerPidPath, 'utf8'), 10); } catch (e) { return; }
  if (ownerPid === process.pid || !isPidAlive(ownerPid)) return;

  console.log(`  Previous instance (pid ${ownerPid}) is still running — waiting for it to release the database...`);
  // A short grace period, then ask it to stop: waiting longer only made the
  // first visitor after an idle spell wait (Hostinger often leaves the old
  // worker running).
  if (waitUntilDead(ownerPid, 1000)) return;

  if (looksLikeNodeProcess(ownerPid)) {
    console.warn(`  pid ${ownerPid} did not exit — asking it to shut down (SIGTERM).`);
    try { process.kill(ownerPid, 'SIGTERM'); } catch (e) {}
    if (waitUntilDead(ownerPid, 8000)) return;
    console.warn(`  pid ${ownerPid} ignored SIGTERM — forcing it to stop (SIGKILL).`);
    try { process.kill(ownerPid, 'SIGKILL'); } catch (e) {}
    if (waitUntilDead(ownerPid, 4000)) return;
  }

  // Opening the file now would put two writers on it. A crash-and-retry by the
  // host is far cheaper than corrupting the database again.
  console.error(`  ✗ pid ${ownerPid} still holds the database and could not be stopped. Refusing to start.`);
  process.exit(1);
}

// Returns 'ok', 'corrupt' or 'busy'. 'busy' means the file could not be checked
// (locked by another process, or any other error that is not a corruption
// report). A busy file must NEVER be treated as corrupt: on 7 Dec 2026 two
// workers started seconds apart, the second saw "database is locked", treated
// the healthy database as corrupt and moved it aside, leaving the live site on
// an empty database.
function checkFile(file) {
  let conn;
  try {
    conn = new Database(file, { readOnly: true, fileMustExist: true });
    const rows = conn.all('PRAGMA quick_check');
    return rows.length === 1 && Object.values(rows[0])[0] === 'ok' ? 'ok' : 'corrupt';
  } catch (e) {
    const msg = String((e && e.message) || e);
    return /malformed|not a database|corrupt|disk image/i.test(msg) ? 'corrupt' : 'busy';
  } finally {
    try { conn && conn.close(); } catch (e) {}
  }
}

function quickCheck(file) {
  return checkFile(file) === 'ok';
}

function listBackups(backupDir) {
  try {
    return fs.readdirSync(backupDir)
      .filter((f) => /^database-\d{8}-\d{6}\.db$/.test(f))
      .sort()
      .reverse()
      .map((f) => path.join(backupDir, f));
  } catch (e) { return []; }
}

function readRowsLoosely(src, table) {
  try { return src.all(`SELECT * FROM ${table}`); } catch (e) { /* fall through to probing */ }
  let maxId = 20000;
  try {
    const s = src.get('SELECT seq FROM sqlite_sequence WHERE name = ?', [table]);
    if (s && s.seq) maxId = s.seq + 50;
  } catch (e) {}
  const rows = [];
  const sql = `SELECT * FROM ${table} WHERE rowid BETWEEN ? AND ?`;
  for (let a = 1; a <= maxId; a += 25) {
    try { rows.push(...src.all(sql, [a, a + 24])); continue; } catch (e) {}
    for (let r = a; r < a + 25; r++) {
      try { rows.push(...src.all(sql, [r, r])); } catch (e) {}
    }
  }
  return rows;
}

// `overwrite`: the target is a restored backup, so rows still readable in the
// corrupt file are newer and replace the backup's copy. Otherwise it is empty.
function salvageInto(corruptFile, dbPath, schemaSql, overwrite) {
  const dst = new Database(dbPath);
  dst.exec('PRAGMA foreign_keys = OFF');
  try { dst.exec(schemaSql); } catch (e) { /* older backup without newer columns: import by shared columns */ }
  let src;
  const counts = {};
  try {
    src = new Database(corruptFile, { readOnly: true, fileMustExist: true });
    for (const table of TABLES) {
      let srcCols;
      try { srcCols = src.all(`PRAGMA table_info(${table})`).map((c) => c.name); } catch (e) { continue; }
      const dstCols = dst.all(`PRAGMA table_info(${table})`).map((c) => c.name);
      const cols = dstCols.filter((c) => srcCols.includes(c));
      if (!cols.length) continue;
      const rows = readRowsLoosely(src, table);
      const ins = dst.prepare(
        `INSERT OR ${overwrite ? 'REPLACE' : 'IGNORE'} INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`
      );
      let n = 0;
      dst.exec('BEGIN');
      for (const row of rows) {
        try { ins.run(cols.map((c) => (row[c] === undefined ? null : row[c]))); n++; } catch (e) {}
      }
      dst.exec('COMMIT');
      ins.finalize();
      counts[table] = n;
    }
  } finally {
    try { src && src.close(); } catch (e) {}
  }
  dst.exec('DELETE FROM vehicle_images WHERE vehicle_id NOT IN (SELECT id FROM vehicles)');
  dst.exec('DELETE FROM submission_images WHERE submission_id NOT IN (SELECT id FROM vehicle_submissions)');
  dst.exec('UPDATE contact_messages SET vehicle_id = NULL WHERE vehicle_id IS NOT NULL AND vehicle_id NOT IN (SELECT id FROM vehicles)');
  dst.close();
  return counts;
}

function repairIfCorrupt(dbPath, backupDir, schemaSql) {
  if (!fs.existsSync(dbPath)) {
    // A genuinely new install has no backups. If backups exist, the database
    // file went missing: restore the newest healthy backup instead of quietly
    // starting an empty site.
    for (const backup of listBackups(backupDir)) {
      if (!quickCheck(backup) || countVehicles(backup) <= 0) continue;
      fs.copyFileSync(backup, dbPath);
      console.error(`  ✗ Database file was missing. Restored the newest healthy backup ${path.basename(backup)}.`);
      return;
    }
    return;
  }

  // Only a file that SQLite itself reports as damaged is repaired. A busy or
  // unreadable one is retried, and if it stays busy the app refuses to start
  // (Hostinger starts it again shortly) rather than set the live data aside.
  let state = checkFile(dbPath);
  for (let i = 0; state === 'busy' && i < 10; i++) {
    sleepMs(500);
    state = checkFile(dbPath);
  }
  if (state === 'ok') return;
  if (state === 'busy') {
    console.error('  ✗ Database is busy and could not be checked. Refusing to start; it will be checked again on the next start. Nothing was changed.');
    process.exit(1);
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const aside = `${dbPath}.corrupt-${stamp}`;
  console.error(`  ✗ Database failed its integrity check. Moving it to ${path.basename(aside)} and recovering...`);
  fs.renameSync(dbPath, aside);
  try { fs.rmSync(dbPath + '.lock', { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(dbPath + '-journal', { force: true }); } catch (e) {}

  try {
    let restoredFrom = null;
    for (const backup of listBackups(backupDir)) {
      if (!quickCheck(backup) || countVehicles(backup) <= 0) continue;
      fs.copyFileSync(backup, dbPath);
      restoredFrom = path.basename(backup);
      break;
    }

    const counts = salvageInto(aside, dbPath, schemaSql, !!restoredFrom);
    console.error(restoredFrom
      ? `  ✓ Restored backup ${restoredFrom}, then merged newer rows still readable in the corrupt file: ${JSON.stringify(counts)}`
      : `  ✓ No usable backup — salvaged readable rows into a fresh database: ${JSON.stringify(counts)}`);
  } catch (e) {
    // A half-finished recovery must not leave the site on an empty database.
    // Put the original file back and stop; the next start tries again.
    console.error('  ✗ Recovery failed, putting the original database back:', e && e.message);
    try { fs.rmSync(dbPath, { force: true }); } catch (e2) {}
    try { fs.rmSync(dbPath + '.lock', { recursive: true, force: true }); } catch (e2) {}
    try { fs.renameSync(aside, dbPath); } catch (e2) { console.error('  ✗ Could not put it back:', e2.message); }
    process.exit(1);
  }
}

function startBackups(raw, dbPath, backupDir) {
  function backupNow() {
    try {
      const existing = listBackups(backupDir);
      if (existing.length) {
        const age = Date.now() - fs.statSync(existing[0]).mtimeMs;
        if (age < BACKUP_MIN_GAP_MS) return;
      }
      const rows = raw.all('PRAGMA quick_check');
      if (!(rows.length === 1 && Object.values(rows[0])[0] === 'ok')) {
        console.error('  ✗ Skipping backup: live database failed its integrity check.');
        return;
      }
      // An empty shop is never worth a backup slot: after 7 Dec 2026 the
      // rotation filled every slot with copies of an empty database and the
      // good copies were deleted.
      let cars = 0;
      try { cars = raw.get('SELECT COUNT(*) AS n FROM vehicles').n; } catch (e) {}
      if (!cars) return;
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const file = path.join(backupDir, `database-${stamp.slice(0, 8)}-${stamp.slice(8)}.db`);
      raw.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      if (!quickCheck(file)) { fs.rmSync(file, { force: true }); return; }
      listBackups(backupDir).slice(BACKUP_KEEP).forEach((f) => fs.rmSync(f, { force: true }));
    } catch (e) {
      console.error('  ✗ Backup failed:', e.message);
    }
  }
  backupNow();
  setInterval(backupNow, BACKUP_EVERY_MS).unref();
}

/* ─────────── Recovery when the live database came up empty ─────────── */

function stampNow() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

// Number of cars in a database file, or -1 if it can't be read.
function countVehicles(file) {
  let conn;
  try {
    conn = new Database(file, { readOnly: true, fileMustExist: true });
    return conn.get('SELECT COUNT(*) AS n FROM vehicles').n;
  } catch (e) {
    return -1;
  } finally {
    try { conn && conn.close(); } catch (e) {}
  }
}

// Copies enquiries and Sell-Your-Car leads that arrived while the site was
// running on the empty database into the recovered one, with new ids.
function mergeNewActivity(fromFile, intoFile) {
  const src = new Database(fromFile, { readOnly: true, fileMustExist: true });
  const dst = new Database(intoFile);
  const counts = { contact_messages: 0, vehicle_submissions: 0, submission_images: 0 };
  try {
    const colsOf = (db, t) => { try { return db.all(`PRAGMA table_info(${t})`).map((c) => c.name); } catch (e) { return []; } };
    const shared = (t) => { const d = colsOf(dst, t); return colsOf(src, t).filter((c) => c !== 'id' && d.includes(c)); };
    const insert = (t, cols, row) => dst.run(
      `INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => (row[c] === undefined ? null : row[c]))
    );
    dst.exec('BEGIN');

    const mCols = shared('contact_messages');
    if (mCols.length) {
      for (const row of src.all('SELECT * FROM contact_messages ORDER BY id')) {
        if (mCols.includes('vehicle_id')) row.vehicle_id = null; // the empty database had no cars
        insert('contact_messages', mCols, row); counts.contact_messages++;
      }
    }

    const sCols = shared('vehicle_submissions');
    const iCols = shared('submission_images').filter((c) => c !== 'submission_id');
    if (sCols.length) {
      for (const row of src.all('SELECT * FROM vehicle_submissions ORDER BY id')) {
        const newId = insert('vehicle_submissions', sCols, row).lastInsertRowid;
        dst.run('UPDATE vehicle_submissions SET submission_number = ? WHERE id = ?', ['DX-' + String(newId).padStart(5, '0'), newId]);
        counts.vehicle_submissions++;
        for (const img of src.all('SELECT * FROM submission_images WHERE submission_id = ? ORDER BY id', [row.id])) {
          img.submission_id = newId;
          insert('submission_images', iCols.concat('submission_id'), img); counts.submission_images++;
        }
      }
    }
    dst.exec('COMMIT');
  } catch (e) {
    try { dst.exec('ROLLBACK'); } catch (e2) {}
    throw e;
  } finally {
    try { src.close(); } catch (e) {}
    try { dst.close(); } catch (e) {}
  }
  return counts;
}

// If the live database has no cars but a set-aside copy or a backup does,
// the live data was lost by mistake (as on 7 Dec 2026). Put the newest copy
// that has cars back in place, keep the empty file as database.db.empty-*,
// and carry over any enquiries or leads received in the meantime.
function recoverIfEmpty(dbPath, backupDir, schemaSql) {
  if (!fs.existsSync(dbPath) || countVehicles(dbPath) !== 0) return;

  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  const asides = fs.readdirSync(dir)
    .filter((f) => f.startsWith(base + '.corrupt-'))
    .map((f) => path.join(dir, f));
  const byNewest = (a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;

  // Newest healthy copy that actually has cars: set-aside files keep the
  // time of their last real write, backups the time they were taken.
  const healthy = asides.concat(listBackups(backupDir))
    .filter((f) => checkFile(f) === 'ok' && countVehicles(f) > 0)
    .sort(byNewest);
  const chosen = healthy[0] || null;
  const damaged = chosen ? null : (asides.sort(byNewest)[0] || null);
  if (!chosen && !damaged) return;

  const emptyAside = `${dbPath}.empty-${stampNow()}`;
  console.error(`  ✗ Live database has no cars, but ${path.basename(chosen || damaged)} does. Restoring it; the empty file is kept as ${path.basename(emptyAside)}.`);
  fs.renameSync(dbPath, emptyAside);
  try { fs.rmSync(dbPath + '.lock', { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(dbPath + '-journal', { force: true }); } catch (e) {}

  try {
    if (chosen) {
      fs.copyFileSync(chosen, dbPath); // copy, so the source file stays as it was
    } else {
      salvageInto(damaged, dbPath, schemaSql, false);
    }
    const cars = countVehicles(dbPath);
    if (cars <= 0) throw new Error('the restored copy has no readable cars');
    const merged = mergeNewActivity(emptyAside, dbPath);
    console.error(`  ✓ Restored ${cars} cars from ${path.basename(chosen || damaged)}. Carried over from the empty period: ${JSON.stringify(merged)}`);
  } catch (e) {
    console.error('  ✗ Restore failed, keeping the current database:', e && e.message);
    try { fs.rmSync(dbPath, { force: true }); } catch (e2) {}
    try { fs.rmSync(dbPath + '.lock', { recursive: true, force: true }); } catch (e2) {}
    fs.renameSync(emptyAside, dbPath);
  }
}

/* ─────────── Only one copy of the app may use the database ─────────── */

// Hostinger can start two workers within seconds of each other. Starting up
// (stopping the old owner, checking, repairing, opening) is done by one
// process at a time: the others wait here until it has finished, then take
// over from it in turn. A start that died leaves a stale lock, cleared after
// two minutes.
function acquireStartLock(lockDir) {
  const giveUpAt = Date.now() + 45000;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      const release = () => { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e) {} };
      process.once('exit', release);
      return release;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age;
      try { age = Date.now() - fs.statSync(lockDir).mtimeMs; } catch (e2) { continue; }
      if (age > 120000) { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e2) {} continue; }
      if (Date.now() > giveUpAt) {
        console.error('  ✗ Another copy of the app is still starting. Exiting; it will be started again.');
        process.exit(1);
      }
      sleepMs(250);
    }
  }
}

// After a newer copy has taken over (its pid is in the owner file), an older
// copy must stop touching the database at once, even if it missed SIGTERM.
function watchOwnership(ownerPidPath, onLost) {
  const timer = setInterval(() => {
    let owner;
    try { owner = parseInt(fs.readFileSync(ownerPidPath, 'utf8'), 10); } catch (e) { return; }
    if (owner && owner !== process.pid && isPidAlive(owner)) {
      clearInterval(timer);
      console.warn(`  A newer copy of the app (pid ${owner}) owns the database now. This copy (pid ${process.pid}) is stopping.`);
      try { onLost(); } catch (e) {}
      process.exit(0);
    }
  }, 1000);
  timer.unref();
}

module.exports = {
  ensureExclusiveOwnership, repairIfCorrupt, recoverIfEmpty, startBackups, quickCheck,
  acquireStartLock, watchOwnership, countVehicles
};
