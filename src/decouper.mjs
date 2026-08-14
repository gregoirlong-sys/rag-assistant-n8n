// ──────────────────────────────────────────────────────────────
// Decoupage du corpus markdown en chunks
//
// Le decoupage est la moitie de la qualite d'un RAG. Trois partis pris :
//
//  1. On decoupe sur la HIERARCHIE DES TITRES, pas tous les N caracteres.
//     Une page de doc n8n est deja structuree ; couper au milieu d'une
//     section produit des chunks qui ne repondent a rien.
//  2. Chaque chunk est prefixe de son fil d'ariane ("Code node > Usage").
//     Un extrait sorti de sa page perd son sujet : sans ce prefixe, un
//     paragraphe qui dit "cliquez sur Add option" ne parle de rien.
//  3. Les blocs de code ne sont jamais coupes en deux. Sur une doc
//     technique c'est souvent le code qui porte la reponse.
// ──────────────────────────────────────────────────────────────

import { getEncoding } from "js-tiktoken";
import matter from "gray-matter";
import { readFileSync } from "node:fs";
import path from "node:path";

const encodeur = getEncoding("cl100k_base");

export const MAX_TOKENS = 800;   // plafond d'un chunk
export const MIN_TOKENS = 250;   // en dessous, on fusionne avec la section suivante
                                 // (releve de 80 a 250 apres un premier run : la mediane
                                 //  tombait a 187 tokens, trop court pour repondre seul)
export const CHEVAUCHEMENT = 1;  // nb de paragraphes repris d'un sous-chunk au suivant

export function compterTokens(texte) {
  return encodeur.encode(texte).length;
}

// ── URL publique correspondant a un fichier du repo n8n-docs ──
// docs/integrations/index.md        -> https://docs.n8n.io/integrations/
// docs/hosting/installation/npm.md  -> https://docs.n8n.io/hosting/installation/npm/
export function urlDepuisChemin(cheminRelatif) {
  const sansExt = cheminRelatif.replace(/\\/g, "/").replace(/\.md$/i, "");
  const sansIndex = sansExt.replace(/\/index$/i, "");
  return `https://docs.n8n.io/${sansIndex}/`.replace(/\/{2,}$/, "/");
}

// ── Nettoyage des specificites MkDocs Material ──
export function nettoyerMarkdown(texte) {
  return (
    texte
      // inclusions de snippets : --8<-- "_snippets/xxx.md"
      .replace(/^\s*--8<--.*$/gm, "")
      // attributs d'affichage : { .md-button }, { data-x="y" }
      .replace(/\{\s*[.:#][^}\n]*\}/g, "")
      // admonitions MkDocs : "!!! note "Titre"" -> "Note : Titre"
      .replace(/^(\s*)!!!\s+(\w+)(?:\s+"([^"]*)")?\s*$/gm, (_m, indent, type, titre) =>
        `${indent}${majuscule(type)}${titre ? ` : ${titre}` : ""}`
      )
      .replace(/^(\s*)\?\?\?\+?\s+(\w+)(?:\s+"([^"]*)")?\s*$/gm, (_m, indent, type, titre) =>
        `${indent}${majuscule(type)}${titre ? ` : ${titre}` : ""}`
      )
      // commentaires HTML
      .replace(/<!--[\s\S]*?-->/g, "")
      // ancres auto-generees par MkDocs : <a href="#titre" id="titre"></a>
      // Invisibles a la lecture du markdown, mais elles polluaient les titres,
      // donc le fil d'ariane, donc les embeddings et l'affichage des sources.
      // Cible volontairement etroite (balises vides) pour ne pas abimer les
      // exemples de code HTML presents dans la doc.
      .replace(/<a\b[^>]*>\s*<\/a>/gi, "")
      .replace(/<(span|div)\b[^>]*>\s*<\/\1>/gi, "")
      // lignes vides multiples
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

function majuscule(mot) {
  return mot.charAt(0).toUpperCase() + mot.slice(1);
}

// ── Segmentation d'une page en sections suivant les titres ──
// Renvoie [{ niveau, titre, fil: [..], corps }]
function segmenterEnSections(markdown, titrePage) {
  const lignes = markdown.split("\n");
  const sections = [];
  const pile = [];              // titres ouverts, du plus haut au plus bas
  let courante = { niveau: 0, titre: titrePage, fil: [], corps: [] };
  let dansBlocCode = false;

  for (const ligne of lignes) {
    if (/^\s*(```|~~~)/.test(ligne)) dansBlocCode = !dansBlocCode;

    const titre = !dansBlocCode && ligne.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (titre) {
      if (courante.corps.join("\n").trim()) sections.push(courante);

      const niveau = titre[1].length;
      const libelle = titre[2].replace(/[*_`]/g, "").trim();

      while (pile.length && pile[pile.length - 1].niveau >= niveau) pile.pop();
      const fil = [titrePage, ...pile.map((p) => p.titre)].filter(Boolean);
      pile.push({ niveau, titre: libelle });

      courante = { niveau, titre: libelle, fil, corps: [] };
      continue;
    }
    courante.corps.push(ligne);
  }
  if (courante.corps.join("\n").trim()) sections.push(courante);

  return sections.map((s) => ({ ...s, corps: s.corps.join("\n").trim() }));
}

// ── Decoupe un texte long en morceaux <= MAX_TOKENS, sans casser les blocs de code ──
function decouperTexteLong(texte) {
  const blocs = separerParagraphesEtCode(texte);
  const morceaux = [];
  let courant = [];
  let tokensCourant = 0;

  for (const bloc of blocs) {
    const tokensBloc = compterTokens(bloc);

    // Un bloc unique trop gros (gros exemple de code) : on le coupe a la ligne
    if (tokensBloc > MAX_TOKENS) {
      if (courant.length) {
        morceaux.push(courant.join("\n\n"));
        courant = [];
        tokensCourant = 0;
      }
      morceaux.push(...couperParLignes(bloc));
      continue;
    }

    if (tokensCourant + tokensBloc > MAX_TOKENS && courant.length) {
      morceaux.push(courant.join("\n\n"));
      // Chevauchement : on reprend le dernier paragraphe pour ne pas perdre le
      // fil entre deux morceaux — mais seulement s'il est court, sinon le
      // morceau suivant depasse le plafond (constate a 1 728 tokens au 1er run).
      const queue = courant.slice(-CHEVAUCHEMENT);
      const tokensQueue = compterTokens(queue.join("\n\n"));
      courant = tokensQueue <= MAX_TOKENS / 5 ? queue : [];
      tokensCourant = tokensQueue <= MAX_TOKENS / 5 ? tokensQueue : 0;
    }
    courant.push(bloc);
    tokensCourant += tokensBloc;
  }
  if (courant.length) morceaux.push(courant.join("\n\n"));

  return morceaux.filter((m) => m.trim());
}

// Separe en paragraphes, en gardant chaque bloc de code d'un seul tenant
function separerParagraphesEtCode(texte) {
  const lignes = texte.split("\n");
  const blocs = [];
  let tampon = [];
  let dansCode = false;

  const vider = () => {
    const t = tampon.join("\n").trim();
    if (t) blocs.push(t);
    tampon = [];
  };

  for (const ligne of lignes) {
    if (/^\s*(```|~~~)/.test(ligne)) {
      if (!dansCode) vider();
      dansCode = !dansCode;
      tampon.push(ligne);
      if (!dansCode) vider();
      continue;
    }
    if (!dansCode && ligne.trim() === "") {
      vider();
      continue;
    }
    tampon.push(ligne);
  }
  vider();
  return blocs;
}

function couperParLignes(bloc) {
  const lignes = bloc.split("\n");
  const morceaux = [];
  let courant = [];
  let tokens = 0;
  for (const ligne of lignes) {
    // Filet de securite : une ligne peut a elle seule depasser le plafond
    // (workflow JSON minifie sur une seule ligne, tableau de 300 colonnes).
    // Sans ce cas, un chunk de 23 000 tokens sort du decoupage et l'API le refuse.
    const morceauxLigne = compterTokens(ligne) > MAX_TOKENS ? couperParCaracteres(ligne) : [ligne];

    for (const part of morceauxLigne) {
      const t = compterTokens(part) + 1;
      if (tokens + t > MAX_TOKENS && courant.length) {
        morceaux.push(courant.join("\n"));
        courant = [];
        tokens = 0;
      }
      courant.push(part);
      tokens += t;
    }
  }
  if (courant.length) morceaux.push(courant.join("\n"));
  return morceaux;
}

// Dernier recours : decoupage sur les tokens reels, pas sur une regle de trois
// en caracteres — un JSON minifie tourne autour de 2 caracteres par token et
// non 4, ce qui laissait passer des morceaux de 1 728 tokens.
function couperParCaracteres(texte) {
  const tokens = encodeur.encode(texte);
  const parts = [];
  for (let i = 0; i < tokens.length; i += MAX_TOKENS) {
    parts.push(encodeur.decode(tokens.slice(i, i + MAX_TOKENS)));
  }
  return parts;
}

// ──────────────────────────────────────────────────────────────
// Point d'entree : un fichier markdown -> liste de chunks prets a embedder
// ──────────────────────────────────────────────────────────────
export function decouperPage(cheminAbsolu, racineCorpus) {
  const brut = readFileSync(cheminAbsolu, "utf8");
  const { data: frontMatter, content } = matter(brut);

  const cheminRelatif = path
    .relative(racineCorpus, cheminAbsolu)
    .replace(/\\/g, "/");
  const url = urlDepuisChemin(cheminRelatif);

  const propre = nettoyerMarkdown(content);
  if (!propre) return [];

  // Titre : front matter, sinon premier h1, sinon nom de fichier
  const h1 = propre.match(/^#\s+(.+)$/m);
  const titrePage =
    frontMatter.title?.trim() ||
    (h1 ? h1[1].replace(/[*_`]/g, "").trim() : path.basename(cheminRelatif, ".md"));

  const sections = segmenterEnSections(propre, titrePage);

  // 1er passage : fusionner les sections trop courtes avec la suivante,
  // tant que le resultat reste sous le plafond. Une section de doc n8n fait
  // souvent trois phrases : isolee, elle ne repond a aucune question.
  const fusionnees = [];
  for (const section of sections) {
    const precedente = fusionnees[fusionnees.length - 1];
    if (precedente) {
      const tokensPrecedente = compterTokens(precedente.corps);
      const tokensSection = compterTokens(section.corps);
      if (tokensPrecedente < MIN_TOKENS && tokensPrecedente + tokensSection <= MAX_TOKENS) {
        precedente.corps = `${precedente.corps}\n\n${section.titre ? `## ${section.titre}\n\n` : ""}${section.corps}`;
        continue;
      }
    }
    fusionnees.push({ ...section });
  }

  // 2e passage : couper ce qui depasse, prefixer du fil d'ariane
  const chunks = [];
  for (const section of fusionnees) {
    const fil = [...(section.fil || []), section.titre]
      .filter((v, i, a) => v && a.indexOf(v) === i)
      .join(" > ");

    for (const morceau of decouperTexteLong(section.corps)) {
      const contenu = `${fil}\n\n${morceau}`.trim();
      const nbTokens = compterTokens(contenu);
      if (nbTokens < 20) continue;          // ferraille : ancres, images seules
      chunks.push({
        chemin: cheminRelatif,
        url,
        titre: titrePage,
        fil,
        contenu,
        nbTokens,
        source: "docs",
      });
    }
  }
  return chunks;
}

// ── Apercu en ligne de commande : npm run decouper:apercu -- <fichier> ──
if (process.argv[1]?.endsWith("decouper.mjs") && process.argv.includes("--apercu")) {
  const racine = process.env.CORPUS_DOCS || "C:/Users/Grego/rag-n8n-corpus/docs";
  const cible =
    process.argv.find((a) => a.endsWith(".md")) ||
    path.join(racine, "integrations/builtin/core-nodes/n8n-nodes-base.code/index.md");
  const chunks = decouperPage(path.resolve(cible), path.resolve(racine));
  console.log(`${chunks.length} chunks pour ${cible}\n`);
  for (const c of chunks) {
    console.log("─".repeat(70));
    console.log(`[${c.nbTokens} tokens] ${c.fil}`);
    console.log(c.contenu.slice(0, 400));
  }
}
