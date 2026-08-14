// ──────────────────────────────────────────────────────────────
// Generation de la reponse : extraits recuperes -> Claude -> reponse citee
//
// Deux regles qui separent un RAG d'un chatbot qui invente :
//  1. Le modele ne repond QUE depuis les extraits fournis, et dit quand il
//     ne sait pas. C'est la moitie de la valeur d'un RAG en clientele.
//  2. Chaque affirmation porte un numero de source, et chaque numero renvoie
//     a une URL verifiable. Une reponse sans source n'est pas verifiable,
//     donc pas utilisable en support client.
//
//   node src/repondre.mjs "how do I loop over items in the Code node"
// ──────────────────────────────────────────────────────────────

import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import { rechercher } from "./rechercher.mjs";
import { fermerPool } from "./db.mjs";

// Modele par defaut : Claude Haiku 4.5 — la demo est publique, et ce qu'elle
// demontre est le pipeline (decoupage, recherche hybride, citations,
// evaluation), pas la puissance du modele. Surchargeable sans redeployer.
export const MODELE = process.env.MODELE_REPONSE || "claude-haiku-4-5";

// Le parametre `effort` n'existe que sur les modeles recents (Opus 4.5+,
// Sonnet 4.6+) : l'envoyer a Haiku 4.5 fait echouer la requete. On l'ajoute
// donc seulement quand le modele le supporte.
function optionsModele(modele) {
  const supporteEffort = /^claude-(opus-(4-[5-9]|5)|sonnet-(4-6|5)|fable-5)/.test(modele);
  return supporteEffort ? { output_config: { effort: "low" } } : {};
}

const INSTRUCTIONS = `Tu es un assistant qui repond aux questions sur n8n, l'outil d'automatisation de workflows.

Tu disposes d'extraits de la documentation officielle n8n. Regles absolues :

1. LANGUE — Reponds dans la langue de la question posee, jamais dans une autre.
   Question en anglais -> reponse entierement en anglais. Question en francais ->
   reponse en francais. Ces instructions sont en francais et les extraits en
   anglais : ni l'un ni l'autre ne determine ta langue de reponse, seule la
   question compte.
2. Reponds UNIQUEMENT a partir des extraits fournis. N'utilise jamais tes connaissances generales sur n8n, meme si tu es certain de la reponse.
3. Cite tes sources avec des numeros entre crochets — [1], [2] — places juste apres l'affirmation qu'ils appuient. Chaque affirmation factuelle porte au moins une source.
4. Si les extraits ne permettent pas de repondre, dis-le franchement, dans la langue de la question. Ne comble jamais un trou par une supposition.
5. Si les extraits se contredisent ou sont ambigus, signale-le au lieu de trancher.
6. Va droit au but : la reponse d'abord, les details ensuite. Reprends le code des extraits quand il eclaire la reponse.`;

let _client = null;
function client() {
  if (!_client) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error("ANTHROPIC_API_KEY absente — la renseigner dans .env");
    }
    _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _client;
}

// ── Detection de langue, francais vs anglais ──
// Haiku 4.5 repondait en francais a des questions anglaises : le prompt
// systeme est en francais et l'emporte sur la consigne de langue. Une
// instruction ne suffit donc pas — on detecte la langue et on l'impose en
// fin de message, la position que les modeles suivent le mieux.
export function detecterLangue(question) {
  const t = ` ${question.toLowerCase()} `;
  const marqueursFr = /[àâçéèêëîïôûùü]|\b(comment|pourquoi|quel|quelle|est-ce|puis-je|je|mon|ma|mes|dans|avec|pour|sur|une|des|les|du|au|qu|ne|pas|faire|peut|dois)\b/g;
  const marqueursEn = /\b(how|why|what|which|can|i|my|the|a|an|in|with|for|on|do|does|is|are|to|of|and|it|use|using)\b/g;
  const fr = (t.match(marqueursFr) || []).length;
  const en = (t.match(marqueursEn) || []).length;
  return fr > en ? "fr" : "en";
}

const CONSIGNE_LANGUE = {
  fr: "Réponds en français.",
  en: "Answer in English. Do not answer in French.",
};

// Met en forme les extraits en blocs numerotes que le modele peut citer
function formaterExtraits(extraits) {
  return extraits
    .map((e, i) => `[${i + 1}] ${e.fil}\nSource : ${e.url}\n\n${e.contenu}`)
    .join("\n\n---\n\n");
}

// k = 10 et non 8 : l'evaluation montre un rappel@5 de 82 % mais un rappel@10
// de 100 %. Avec 8 extraits, des pages pertinentes arrivees aux rangs 9-10
// n'atteignaient jamais le modele — la recuperation avait raison, la reponse
// avait tort. Deux extraits de plus coutent ~700 tokens, rien sur Haiku.
export async function repondre(question, { k = 10 } = {}) {
  const debut = Date.now();

  const extraits = await rechercher(question, { k });
  if (!extraits.length) {
    return {
      reponse: "Aucun extrait pertinent trouve dans la documentation indexee.",
      sources: [],
      extraits: [],
      usage: null,
      latenceMs: Date.now() - debut,
    };
  }

  const message = await client().messages.create({
    model: MODELE,
    max_tokens: 2000,
    // Effort bas quand le modele le supporte : repondre depuis des extraits
    // fournis ne demande pas de raisonnement profond, et la latence compte
    // sur une demo publique.
    ...optionsModele(MODELE),
    system: [
      {
        type: "text",
        text: INSTRUCTIONS,
        // Le prefixe stable est marque pour le cache, et les extraits — qui
        // changent a chaque question — sont volontairement places apres, dans
        // le message. ⚠️ Mesure faite : ces instructions pesent 311 tokens,
        // sous le minimum cacheable de 512, donc le cache ne se declenche pas
        // en pratique (cache_read_input_tokens reste a 0). C'est garde parce
        // que l'ordre reste correct et que le jour ou le prompt grossit, le
        // cache prendra sans rien changer — mais il ne faut pas pretendre
        // qu'il economise quoi que ce soit aujourd'hui.
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [
      {
        role: "user",
        content:
          `Extraits de la documentation n8n :\n\n${formaterExtraits(extraits)}\n\n---\n\n` +
          `Question : ${question}\n\n${CONSIGNE_LANGUE[detecterLangue(question)]}`,
      },
    ],
  });

  const texte = message.content
    .filter((bloc) => bloc.type === "text")
    .map((bloc) => bloc.text)
    .join("");

  // On ne renvoie que les sources reellement citees : une liste de liens que
  // le modele n'a pas utilises donne une fausse impression de sourcage.
  const citees = new Set(
    [...texte.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])).filter((n) => n >= 1 && n <= extraits.length)
  );

  return {
    reponse: texte,
    sources: [...citees]
      .sort((a, b) => a - b)
      .map((n) => ({ numero: n, titre: extraits[n - 1].fil, url: extraits[n - 1].url })),
    extraits,
    usage: message.usage,
    latenceMs: Date.now() - debut,
  };
}

// ── Usage en ligne de commande ──
if (process.argv[1]?.endsWith("repondre.mjs")) {
  const question = process.argv.slice(2).join(" ");
  if (!question) {
    console.error('Usage : node src/repondre.mjs "ma question"');
    process.exit(1);
  }

  const r = await repondre(question);
  console.log(`\n${"═".repeat(70)}\n${question}\n${"═".repeat(70)}\n`);
  console.log(r.reponse);
  console.log(`\n${"─".repeat(70)}\nSources citées :`);
  for (const s of r.sources) console.log(`  [${s.numero}] ${s.titre}\n      ${s.url}`);
  if (!r.sources.length) console.log("  aucune");
  console.log(
    `\n${r.latenceMs} ms · ${r.usage?.input_tokens ?? 0} tokens entrée ` +
      `(dont ${r.usage?.cache_read_input_tokens ?? 0} depuis le cache) · ${r.usage?.output_tokens ?? 0} sortie`
  );
  await fermerPool();
}
