// ──────────────────────────────────────────────────────────────
// Applique le schema SQL. Idempotent : relancable sans risque.
//
//   node src/migrer.mjs           applique sql/001_rag.sql
//   node src/migrer.mjs --index   cree l'index vectoriel HNSW (apres ingestion)
//   node src/migrer.mjs --etat    affiche l'etat de la base
// ──────────────────────────────────────────────────────────────

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPool, fermerPool } from "./db.mjs";

const ici = path.dirname(fileURLToPath(import.meta.url));

const FICHIERS_SQL = ["001_rag.sql", "002_demo.sql"];

async function appliquerSchema() {
  for (const fichier of FICHIERS_SQL) {
    const sql = readFileSync(path.join(ici, "..", "sql", fichier), "utf8");
    await getPool().query(sql);
    console.log(`✓ ${fichier} applique`);
  }
}

async function creerIndexVectoriel() {
  const pool = getPool();
  console.log("Construction de l'index HNSW — quelques minutes sur 10 000+ vecteurs…");
  try {
    await pool.query(
      "create index if not exists rag_chunks_embedding_idx on rag_chunks using hnsw (embedding vector_cosine_ops)"
    );
    console.log("✓ Index HNSW cree");
  } catch (erreur) {
    // pgvector < 0.5 : pas de HNSW, on retombe sur IVFFlat
    console.warn(`HNSW indisponible (${erreur.message}) — bascule sur IVFFlat`);
    await pool.query(
      "create index if not exists rag_chunks_embedding_idx on rag_chunks using ivfflat (embedding vector_cosine_ops) with (lists = 120)"
    );
    console.log("✓ Index IVFFlat cree");
  }
}

async function afficherEtat() {
  const pool = getPool();
  const { rows } = await pool.query(`
    select count(*)::int                             as chunks,
           count(distinct chemin)::int               as pages,
           coalesce(sum(nb_tokens), 0)::bigint       as tokens,
           pg_size_pretty(pg_total_relation_size('rag_chunks')) as taille
    from rag_chunks
  `);
  const { rows: runs } = await pool.query(
    "select id, statut, demarre_le, chunks_inseres, chunks_sautes, echecs, cout_usd from rag_runs order by id desc limit 5"
  );
  console.log("État de la base :", rows[0]);
  console.log("5 derniers runs :");
  console.table(runs);
}

const args = process.argv.slice(2);
try {
  if (args.includes("--etat")) await afficherEtat();
  else if (args.includes("--index")) await creerIndexVectoriel();
  else await appliquerSchema();
} catch (erreur) {
  console.error("✗ Échec :", erreur.message);
  process.exitCode = 1;
} finally {
  await fermerPool();
}
