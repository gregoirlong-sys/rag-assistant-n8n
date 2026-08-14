// ──────────────────────────────────────────────────────────────
// Ingestion du corpus : markdown -> chunks -> embeddings -> Postgres
//
//   node src/ingerer.mjs                 corpus complet
//   node src/ingerer.mjs --limite 40     40 fichiers, pour verifier la chaine
//   node src/ingerer.mjs --a-blanc       decoupe et chiffre, sans appeler l'API
//
// Proprietes qui font la difference entre une demo et un pipeline :
//  · IDEMPOTENCE — le hash du contenu porte une contrainte unique, un second
//    passage ne re-facture rien et ne duplique rien.
//  · REPRISE — l'ecriture se fait lot par lot ; une coupure au chunk 8 000
//    n'oblige pas a tout refaire, il suffit de relancer.
//  · JOURNALISATION — chaque run laisse une ligne dans rag_runs avec ses
//    compteurs, son cout et le detail des echecs.
//  · TOLERANCE — un fichier illisible ou un lot refuse est journalise et
//    n'interrompt pas les 12 000 autres.
// ──────────────────────────────────────────────────────────────

import { readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import "dotenv/config";

import { getPool, fermerPool } from "./db.mjs";
import { decouperPage } from "./decouper.mjs";
import { embedder, coutDe, MODELE, DIMENSIONS } from "./embeddings.mjs";

const RACINE = path.resolve(process.env.CORPUS_DOCS || "C:/Users/Grego/rag-n8n-corpus/docs");

// Dossiers sans valeur pour la recherche : fragments reutilisables, workflows JSON,
// journal des versions (bruyant et vite perime).
const DOSSIERS_EXCLUS = new Set(["_snippets", "_workflows", "reusable-content", "changelog"]);

const args = process.argv.slice(2);
const aBlanc = args.includes("--a-blanc");
const limite = args.includes("--limite")
  ? Number(args[args.indexOf("--limite") + 1])
  : Infinity;

function listerMarkdown(dossier) {
  const trouves = [];
  for (const entree of readdirSync(dossier)) {
    const complet = path.join(dossier, entree);
    if (statSync(complet).isDirectory()) {
      if (DOSSIERS_EXCLUS.has(entree)) continue;
      trouves.push(...listerMarkdown(complet));
    } else if (entree.toLowerCase().endsWith(".md") && !entree.startsWith("_")) {
      trouves.push(complet);
    }
  }
  return trouves;
}

const hacher = (url, contenu) =>
  createHash("sha256").update(`${url}\n${contenu}`).digest("hex");

async function main() {
  const pool = getPool();
  console.log(`Corpus : ${RACINE}`);
  console.log(`Modèle : ${MODELE} en ${DIMENSIONS} dimensions${aBlanc ? "  (à blanc)" : ""}\n`);

  // ── 1. Découpage ──
  const fichiers = listerMarkdown(RACINE).slice(0, limite);
  const chunks = [];
  const echecs = [];

  for (const fichier of fichiers) {
    try {
      chunks.push(...decouperPage(fichier, RACINE));
    } catch (erreur) {
      echecs.push({ fichier: path.relative(RACINE, fichier), erreur: erreur.message });
    }
  }

  for (const c of chunks) c.hash = hacher(c.url, c.contenu);

  const tokensTotal = chunks.reduce((s, c) => s + c.nbTokens, 0);
  console.log(`${fichiers.length} fichiers → ${chunks.length} chunks, ${tokensTotal.toLocaleString("fr-FR")} tokens`);
  console.log(`Coût d'embedding si tout est neuf : ${coutDe(tokensTotal).toFixed(4)} $`);
  if (echecs.length) console.log(`${echecs.length} fichier(s) illisible(s), journalisés`);

  if (aBlanc) {
    const parTaille = chunks.map((c) => c.nbTokens).sort((a, b) => a - b);
    const mediane = parTaille[Math.floor(parTaille.length / 2)] ?? 0;
    console.log(`\nTaille des chunks — médiane ${mediane}, min ${parTaille[0] ?? 0}, max ${parTaille.at(-1) ?? 0}`);
    return;
  }

  // ── 2. Ouverture du run ──
  const { rows: [run] } = await pool.query(
    "insert into rag_runs (fichiers_lus, chunks_produits) values ($1, $2) returning id",
    [fichiers.length, chunks.length]
  );
  console.log(`\nRun #${run.id} ouvert`);

  // ── 3. Idempotence : on écarte ce qui est déjà en base ──
  const { rows: dejaLa } = await pool.query(
    "select hash from rag_chunks where hash = any($1::text[])",
    [chunks.map((c) => c.hash)]
  );
  const connus = new Set(dejaLa.map((r) => r.hash));

  // dédoublonnage interne au corpus (pages qui se répètent mot pour mot)
  const vus = new Set();
  const aFaire = chunks.filter((c) => {
    if (connus.has(c.hash) || vus.has(c.hash)) return false;
    vus.add(c.hash);
    return true;
  });
  const sautes = chunks.length - aFaire.length;

  console.log(`${sautes} chunk(s) déjà connus ou dupliqués → sautés`);
  console.log(`${aFaire.length} chunk(s) à embedder\n`);

  if (!aFaire.length) {
    await pool.query(
      "update rag_runs set statut='termine', termine_le=now(), chunks_sautes=$2, detail_echecs=$3 where id=$1",
      [run.id, sautes, JSON.stringify(echecs)]
    );
    console.log("Rien à faire — la base est à jour.");
    return;
  }

  // ── 4. Embeddings + écriture au fil de l'eau ──
  let inseres = 0;
  let tokensFactures = 0;
  const debut = Date.now();

  try {
    await embedder(
      aFaire.map((c) => c.contenu),
      async (vecteurs, decalage, tokensLot) => {
        const lot = aFaire.slice(decalage, decalage + vecteurs.length);
        const client = await pool.connect();
        try {
          await client.query("begin");
          for (let i = 0; i < lot.length; i++) {
            const c = lot[i];
            await client.query(
              `insert into rag_chunks (chemin, url, titre, fil, contenu, hash, nb_tokens, embedding, source)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
               on conflict (hash) do nothing`,
              [c.chemin, c.url, c.titre, c.fil, c.contenu, c.hash, c.nbTokens, JSON.stringify(vecteurs[i]), c.source]
            );
          }
          await client.query("commit");
          inseres += lot.length;
          tokensFactures += tokensLot;
        } catch (erreur) {
          await client.query("rollback");
          echecs.push({ lot: decalage, erreur: erreur.message });
          console.warn(`   ✗ lot ${decalage} non écrit : ${erreur.message}`);
        } finally {
          client.release();
        }

        const pct = Math.round(((decalage + lot.length) / aFaire.length) * 100);
        process.stdout.write(`\r   ${pct}%  ${inseres}/${aFaire.length} chunks — ${coutDe(tokensFactures).toFixed(4)} $   `);
      }
    );
  } catch (erreur) {
    echecs.push({ etape: "embeddings", erreur: erreur.message });
    await pool.query(
      "update rag_runs set statut='echec', termine_le=now(), chunks_inseres=$2, chunks_sautes=$3, echecs=$4, tokens_embeddes=$5, cout_usd=$6, detail_echecs=$7 where id=$1",
      [run.id, inseres, sautes, echecs.length, tokensFactures, coutDe(tokensFactures), JSON.stringify(echecs)]
    );
    console.error(`\n✗ Interrompu : ${erreur.message}`);
    console.error("  Relancer la même commande reprendra où ça s'est arrêté (idempotence par hash).");
    process.exitCode = 1;
    return;
  }

  const secondes = ((Date.now() - debut) / 1000).toFixed(0);

  // ── 5. Purge des chunks devenus obsoletes ──
  // Une page supprimee de la doc, ou un decoupage modifie, laisse en base des
  // extraits que plus rien ne produit. Sans cette etape la base derive : le
  // moteur cite des passages qui n'existent plus a l'URL indiquee.
  // Uniquement sur un run complet — sur --limite on ne connait qu'un sous-ensemble.
  let purges = 0;
  if (limite === Infinity) {
    const { rowCount } = await pool.query(
      "delete from rag_chunks where hash <> all($1::text[])",
      [chunks.map((c) => c.hash)]
    );
    purges = rowCount;
    if (purges) console.log(`\n   ${purges} chunk(s) obsolète(s) purgé(s)`);
  }
  await pool.query(
    "update rag_runs set statut='termine', termine_le=now(), chunks_inseres=$2, chunks_sautes=$3, echecs=$4, tokens_embeddes=$5, cout_usd=$6, detail_echecs=$7 where id=$1",
    [run.id, inseres, sautes, echecs.length, tokensFactures, coutDe(tokensFactures), JSON.stringify(echecs)]
  );

  console.log(`\n\n✓ Run #${run.id} terminé — ${inseres} chunks insérés en ${secondes}s, ${coutDe(tokensFactures).toFixed(4)} $`);
  if (echecs.length) console.log(`  ${echecs.length} incident(s) journalisé(s) dans rag_runs.detail_echecs`);
  console.log("  Étape suivante : node src/migrer.mjs --index");
}

main()
  .catch((erreur) => {
    console.error("✗", erreur);
    process.exitCode = 1;
  })
  .finally(fermerPool);
