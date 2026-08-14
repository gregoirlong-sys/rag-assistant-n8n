// ──────────────────────────────────────────────────────────────
// Connexion Postgres (Supabase) partagee par les scripts du RAG
// ──────────────────────────────────────────────────────────────

import pg from "pg";
import "dotenv/config";

let _pool = null;

export function getPool() {
  if (!_pool) {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL absente — copier .env.example en .env");
    }
    _pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 4,
    });
  }
  return _pool;
}

export async function fermerPool() {
  if (_pool) {
    await _pool.end();
    _pool = null;
  }
}
