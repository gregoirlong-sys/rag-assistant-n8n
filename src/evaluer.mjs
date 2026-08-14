// ──────────────────────────────────────────────────────────────
// Evaluation — la partie qui separe un RAG d'une recherche floue
//
// Sans mesure, "le chatbot repond bien" est une impression. On mesure trois
// choses distinctes, parce qu'elles cassent pour des raisons differentes :
//
//  1. RECUPERATION — la bonne page est-elle remontee, et a quel rang ?
//     Rappel@k (la page attendue est dans les k premiers) et MRR (rang
//     reciproque moyen : 1.0 = toujours en 1re position, 0.5 = en 2e).
//     Si la recuperation echoue, aucun modele ne rattrape : il ne peut pas
//     citer ce qu'il n'a pas recu.
//  2. COMPARAISON DES MODES — hybride vs vectoriel seul vs plein texte seul,
//     sur le meme jeu. C'est ce qui transforme "j'ai fait de l'hybride" en
//     un chiffre defendable devant un client.
//  3. ABSTENTION — sur des questions hors documentation, le systeme doit
//     refuser. Un RAG qui invente est pire qu'un moteur de recherche.
//
//   node src/evaluer.mjs                  recuperation seule, gratuit
//   node src/evaluer.mjs --generation     ajoute citations + abstention (paye)
// ──────────────────────────────────────────────────────────────

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";

import { rechercher } from "./rechercher.mjs";
import { repondre, MODELE } from "./repondre.mjs";
import { fermerPool } from "./db.mjs";

const ici = path.dirname(fileURLToPath(import.meta.url));
const JEU = JSON.parse(readFileSync(path.join(ici, "..", "eval", "questions.json"), "utf8"));

const MODES = ["hybride", "vectoriel", "texte"];
const K_MAX = 10;
const avecGeneration = process.argv.includes("--generation");

// Marqueurs d'un refus explicite, dans les deux langues du jeu
const MOTIFS_REFUS = [
  /ne (couvre|contient|permet|precise|détaille|permettent)/i,
  /pas (d'information|d'élément|de information)/i,
  /aucune? (information|source|extrait|mention)/i,
  /je ne peux pas répondre/i,
  /do(es)? not (cover|contain|include|provide|mention)/i,
  /no information/i,
  /cannot answer/i,
  /don'?t contain/i,
];

const pourcent = (n, total) => (total ? ((n / total) * 100).toFixed(0) + " %" : "—");

// Rang (1-indexe) du premier extrait dont l'URL fait partie des attendues
function rangAttendu(extraits, attendues) {
  for (let i = 0; i < extraits.length; i++) {
    if (attendues.includes(extraits[i].url)) return i + 1;
  }
  return null;
}

async function evaluerRecuperation(questions) {
  const parMode = {};

  for (const mode of MODES) {
    const rangs = [];
    const parCategorie = {};

    for (const q of questions) {
      const extraits = await rechercher(q.question, { k: K_MAX, mode });
      const rang = rangAttendu(extraits, q.sources_attendues);
      rangs.push(rang);

      parCategorie[q.categorie] ??= { total: 0, trouves: 0 };
      parCategorie[q.categorie].total++;
      if (rang) parCategorie[q.categorie].trouves++;
    }

    const total = rangs.length;
    parMode[mode] = {
      "rappel@3": pourcent(rangs.filter((r) => r && r <= 3).length, total),
      "rappel@5": pourcent(rangs.filter((r) => r && r <= 5).length, total),
      "rappel@10": pourcent(rangs.filter((r) => r).length, total),
      MRR: (rangs.reduce((s, r) => s + (r ? 1 / r : 0), 0) / total).toFixed(3),
      parCategorie,
    };
  }
  return parMode;
}

async function evaluerGeneration(questions, horsCorpus) {
  const resultats = { citations: { total: 0, correctes: 0, sansSource: 0 }, abstention: { total: 0, refus: 0 }, cout: 0, latences: [] };

  for (const q of questions) {
    const r = await repondre(q.question, { k: 10 });
    resultats.latences.push(r.latenceMs);
    resultats.citations.total++;
    if (!r.sources.length) resultats.citations.sansSource++;
    // Correct = au moins une source citee fait partie des pages attendues.
    // On evalue ce que le modele a REELLEMENT cite, pas ce qu'on lui a fourni.
    if (r.sources.some((s) => q.sources_attendues.includes(s.url))) resultats.citations.correctes++;
  }

  for (const q of horsCorpus) {
    const r = await repondre(q.question, { k: 10 });
    resultats.latences.push(r.latenceMs);
    resultats.abstention.total++;
    if (MOTIFS_REFUS.some((m) => m.test(r.reponse))) resultats.abstention.refus++;
  }

  return resultats;
}

async function main() {
  const toutes = JEU.questions;
  const ancrees = toutes.filter((q) => q.categorie !== "hors-corpus");
  const horsCorpus = toutes.filter((q) => q.categorie === "hors-corpus");

  console.log(`Jeu d'évaluation : ${ancrees.length} questions ancrées + ${horsCorpus.length} hors-corpus\n`);

  // ── 1. Récupération, par mode ──
  const parMode = await evaluerRecuperation(ancrees);

  console.log("── Récupération (la bonne page remonte-t-elle ?) ──");
  console.table(
    Object.fromEntries(
      MODES.map((m) => [
        m,
        {
          "rappel@3": parMode[m]["rappel@3"],
          "rappel@5": parMode[m]["rappel@5"],
          "rappel@10": parMode[m]["rappel@10"],
          MRR: parMode[m].MRR,
        },
      ])
    )
  );

  console.log("\n── Rappel@10 par catégorie de question ──");
  const categories = [...new Set(ancrees.map((q) => q.categorie))];
  console.table(
    Object.fromEntries(
      categories.map((c) => [
        c,
        Object.fromEntries(
          MODES.map((m) => {
            const s = parMode[m].parCategorie[c];
            return [m, pourcent(s.trouves, s.total)];
          })
        ),
      ])
    )
  );

  // ── 2. Génération ──
  if (!avecGeneration) {
    console.log("\n(génération non évaluée — relancer avec --generation pour mesurer citations et abstention)");
    return;
  }

  console.log(`\n── Génération (modèle : ${MODELE}) ──`);
  const g = await evaluerGeneration(ancrees, horsCorpus);
  const latenceMediane = g.latences.sort((a, b) => a - b)[Math.floor(g.latences.length / 2)];

  console.table({
    "citations correctes": `${g.citations.correctes}/${g.citations.total}  (${pourcent(g.citations.correctes, g.citations.total)})`,
    "réponses sans aucune source": `${g.citations.sansSource}/${g.citations.total}`,
    "abstention hors-corpus": `${g.abstention.refus}/${g.abstention.total}  (${pourcent(g.abstention.refus, g.abstention.total)})`,
    "latence médiane": `${latenceMediane} ms`,
  });
}

main()
  .catch((e) => {
    console.error("✗", e);
    process.exitCode = 1;
  })
  .finally(fermerPool);
