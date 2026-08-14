// ──────────────────────────────────────────────────────────────
// Embeddings OpenAI — text-embedding-3-small reduit a 512 dimensions
//
// Ce qu'une agence regarde ici : est-ce que ca tient debout quand l'API
// repond 429 au milieu de 12 000 chunks. D'ou les reprises exponentielles
// et le fait qu'un lot en echec n'interrompt pas l'ingestion.
// ──────────────────────────────────────────────────────────────

import OpenAI from "openai";
import "dotenv/config";

export const MODELE = "text-embedding-3-small";
export const DIMENSIONS = 512;
export const USD_PAR_MILLION_TOKENS = 0.02;

const TAILLE_LOT = 96;          // nb de textes par appel
const ESSAIS_MAX = 5;

let _client = null;
function client() {
  if (!_client) {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY absente — la renseigner dans .env");
    }
    _client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return _client;
}

const patienter = (ms) => new Promise((r) => setTimeout(r, ms));

// Un lot, avec reprises. Renvoie { vecteurs, tokens }.
async function embedderUnLot(textes) {
  let derniereErreur;
  for (let essai = 1; essai <= ESSAIS_MAX; essai++) {
    try {
      const reponse = await client().embeddings.create({
        model: MODELE,
        dimensions: DIMENSIONS,
        input: textes,
      });
      return {
        vecteurs: reponse.data
          .sort((a, b) => a.index - b.index)
          .map((d) => d.embedding),
        tokens: reponse.usage?.total_tokens ?? 0,
      };
    } catch (erreur) {
      derniereErreur = erreur;
      const statut = erreur?.status ?? 0;
      const recuperable = statut === 429 || statut >= 500 || statut === 0;
      if (!recuperable || essai === ESSAIS_MAX) break;
      const attente = Math.min(2 ** essai * 1000, 30_000);
      console.warn(`   ↻ erreur ${statut || erreur.message} — reprise ${essai}/${ESSAIS_MAX} dans ${attente / 1000}s`);
      await patienter(attente);
    }
  }
  throw derniereErreur;
}

// Embedde une liste de textes par lots. `surLot` est appele apres chaque lot
// pour permettre l'ecriture au fil de l'eau (donc la reprise apres coupure).
export async function embedder(textes, surLot) {
  let tokensTotal = 0;
  for (let i = 0; i < textes.length; i += TAILLE_LOT) {
    const tranche = textes.slice(i, i + TAILLE_LOT);
    const { vecteurs, tokens } = await embedderUnLot(tranche);
    tokensTotal += tokens;
    if (surLot) await surLot(vecteurs, i, tokens);
  }
  return { tokensTotal, coutUsd: (tokensTotal / 1_000_000) * USD_PAR_MILLION_TOKENS };
}

export function coutDe(tokens) {
  return (tokens / 1_000_000) * USD_PAR_MILLION_TOKENS;
}
