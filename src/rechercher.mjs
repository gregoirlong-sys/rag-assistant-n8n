// ──────────────────────────────────────────────────────────────
// Recherche hybride : vecteurs + plein texte, fusionnes par RRF
//
// Pourquoi hybride, et pas seulement du vectoriel comme 90 % des demos :
// la recherche semantique est excellente pour "comment relancer un workflow
// qui a plante", et mauvaise pour "n8n-nodes-base.executeWorkflow" ou
// "SPLIT_IN_BATCHES". Sur une documentation technique, la moitie des vraies
// questions contient un identifiant exact. Le plein texte rattrape ces cas,
// le vectoriel rattrape les formulations libres.
//
// Fusion par RRF (Reciprocal Rank Fusion) : on additionne 1/(k + rang) de
// chaque liste. Pas de reglage de poids a l'aveugle, pas de scores de nature
// differente a normaliser — c'est robuste et ca se justifie devant un client.
//
//   node src/rechercher.mjs "how do I loop over items in the Code node"
// ──────────────────────────────────────────────────────────────

import "dotenv/config";
import OpenAI from "openai";
import { getPool, fermerPool } from "./db.mjs";
import { MODELE, DIMENSIONS } from "./embeddings.mjs";

const K_RRF = 60;              // constante d'amortissement classique
const CANDIDATS = 20;          // profondeur de chaque liste avant fusion

// Poids des deux listes dans la fusion. A 1/1 (RRF standard), l'evaluation a
// montre que le plein texte DEGRADE le resultat sur ce corpus : il remonte du
// bruit qui pousse de bons resultats vectoriels hors du top-10. Reglable par
// variable d'environnement pour pouvoir balayer les valeurs et re-mesurer.
const POIDS_VECTORIEL = Number(process.env.POIDS_VECTORIEL ?? 1);
const POIDS_TEXTE = Number(process.env.POIDS_TEXTE ?? 0.3);

let _openai = null;
function openai() {
  if (!_openai) _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return _openai;
}

export async function embedderQuestion(question) {
  const reponse = await openai().embeddings.create({
    model: MODELE,
    dimensions: DIMENSIONS,
    input: question,
  });
  return reponse.data[0].embedding;
}

// `mode` sert a l'evaluation : on compare hybride / vectoriel seul / plein
// texte seul sur le meme jeu de questions. Sans cette comparaison, "recherche
// hybride" est une affirmation ; avec elle, c'est un chiffre.
export async function rechercher(question, { k = 8, mode = "hybride" } = {}) {
  const pool = getPool();

  if (mode === "texte") {
    const { rows } = await pool.query(
      `select c.id, c.url, c.titre, c.fil, c.contenu, c.nb_tokens,
              ts_rank(c.recherche, websearch_to_tsquery('english', $1))::float8 as score,
              null::int as rang_vectoriel,
              row_number() over (order by ts_rank(c.recherche, websearch_to_tsquery('english', $1)) desc)::int as rang_texte
       from rag_chunks c
       where c.recherche @@ websearch_to_tsquery('english', $1)
       order by score desc
       limit $2`,
      [question, k]
    );
    return rows;
  }

  const vecteur = JSON.stringify(await embedderQuestion(question));

  if (mode === "vectoriel") {
    const { rows } = await pool.query(
      `select c.id, c.url, c.titre, c.fil, c.contenu, c.nb_tokens,
              (1 - (c.embedding <=> $1::vector))::float8 as score,
              row_number() over (order by c.embedding <=> $1::vector)::int as rang_vectoriel,
              null::int as rang_texte
       from rag_chunks c
       where c.embedding is not null
       order by c.embedding <=> $1::vector
       limit $2`,
      [vecteur, k]
    );
    return rows;
  }

  // Les deux listes sont calculees en une requete : moins d'aller-retours
  // reseau vers Supabase, ce qui compte quand la base est distante.
  const { rows } = await pool.query(
    `
    with vectoriel as (
      select id, row_number() over (order by embedding <=> $1::vector) as rang
      from rag_chunks
      where embedding is not null
      order by embedding <=> $1::vector
      limit $2
    ),
    plein_texte as (
      select id, row_number() over (
               order by ts_rank(recherche, websearch_to_tsquery('english', $3)) desc
             ) as rang
      from rag_chunks
      where recherche @@ websearch_to_tsquery('english', $3)
      limit $2
    ),
    fusion as (
      -- ::float8 explicite : pg renvoie les numeric en chaine de caracteres,
      -- et un score qui arrive en string casse tout tri cote JS sans prevenir.
      select coalesce(v.id, p.id) as id,
             -- ::float8 sur les poids : sans cast explicite, Postgres deduit
             -- leur type du contexte (bigint) et rejette toute valeur decimale.
             (coalesce($6::float8 / ($4 + v.rang), 0) + coalesce($7::float8 / ($4 + p.rang), 0))::float8 as score,
             v.rang::int as rang_vectoriel,
             p.rang::int as rang_texte
      from vectoriel v
      full outer join plein_texte p on p.id = v.id
    )
    select c.id, c.url, c.titre, c.fil, c.contenu, c.nb_tokens,
           f.score, f.rang_vectoriel, f.rang_texte
    from fusion f
    join rag_chunks c on c.id = f.id
    order by f.score desc
    limit $5
    `,
    [vecteur, CANDIDATS, question, K_RRF, k, POIDS_VECTORIEL, POIDS_TEXTE]
  );

  return rows;
}

// ── Usage en ligne de commande ──
if (process.argv[1]?.endsWith("rechercher.mjs")) {
  const question = process.argv.slice(2).join(" ");
  if (!question) {
    console.error('Usage : node src/rechercher.mjs "ma question"');
    process.exit(1);
  }
  const debut = Date.now();
  const resultats = await rechercher(question, { k: 8 });
  console.log(`\n"${question}" — ${resultats.length} extraits en ${Date.now() - debut} ms\n`);
  for (const [i, r] of resultats.entries()) {
    const origine = [
      r.rang_vectoriel ? `vecteur #${r.rang_vectoriel}` : null,
      r.rang_texte ? `texte #${r.rang_texte}` : null,
    ]
      .filter(Boolean)
      .join(" + ");
    console.log(`${i + 1}. [${r.score.toFixed(4)} | ${origine}] ${r.fil}`);
    console.log(`   ${r.url}`);
    console.log(`   ${r.contenu.replace(/\s+/g, " ").slice(0, 160)}…\n`);
  }
  await fermerPool();
}
