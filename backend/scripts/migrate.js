#!/usr/bin/env node
// Apply database/schema.sql to whatever DATABASE_URL points at.
//
// On a laptop you run the schema by hand with psql, which is what the README
// says and what the compose file expects. A hosted deployment has no psql and
// often no shell at all — a free Render instance gives you neither — so the
// deploy has to be able to do it itself, and this is how.
//
// It is safe to run on every boot: schema.sql is idempotent by design (every
// CREATE is IF NOT EXISTS, every function is CREATE OR REPLACE, every index
// guarded), which is the same property that lets you re-run it over an
// existing volume. It is not a migration framework and does not pretend to
// be one: there is no version table and no down. It makes the database match
// the file, and the file is the source of truth.
//
//   node scripts/migrate.js            # schema only
//   node scripts/migrate.js --seed     # and the two demo businesses
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from '../db.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sqlDir = path.resolve(here, '..', '..', 'database');

async function run(file) {
  const full = path.join(sqlDir, file);
  const sql = await readFile(full, 'utf8');
  const started = Date.now();
  // One call with the whole file: node-postgres sends a multi-statement
  // string through the simple query protocol, which is what lets the
  // dollar-quoted function bodies in schema.sql survive intact.
  await pool.query(sql);
  console.log(`[migrate] ${file} applied in ${Date.now() - started}ms`);
}

try {
  if (!process.env.DATABASE_URL) {
    console.error('[migrate] DATABASE_URL is not set — nothing to apply');
    process.exit(1);
  }
  await run('schema.sql');
  if (process.argv.includes('--seed')) await run('seed.sql');
  console.log('[migrate] done');
} catch (err) {
  // A deployment that starts against a half-applied schema is worse than one
  // that refuses to start, so this is fatal.
  console.error('[migrate] failed:', err.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
