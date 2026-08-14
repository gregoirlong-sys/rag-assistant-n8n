# Assistant RAG sur la documentation n8n

Un assistant qui répond aux questions sur [n8n](https://n8n.io) à partir de la documentation officielle, **cite ses sources**, et **refuse de répondre** quand la documentation ne contient pas l'information.

**Démo en ligne :** [noriax.fr/demo/assistant-n8n](https://noriax.fr/demo/assistant-n8n) — en français comme en anglais.

---

## Le problème

Un assistant documentaire qui invente est pire qu'un moteur de recherche : il produit des réponses plausibles et fausses, et l'utilisateur n'a aucun moyen de s'en apercevoir. Deux propriétés font la différence, et aucune des deux ne s'obtient en branchant un modèle sur une base vectorielle :

1. **chaque affirmation renvoie à la page qui la justifie**, vérifiable en un clic ;
2. **le système s'abstient** quand il ne sait pas, au lieu de combler le trou.

Ce dépôt contient la chaîne complète — ingestion, recherche, génération, **et l'évaluation qui mesure si tout ça marche vraiment**.

## Ce que ça fait

- Indexe la documentation n8n : **1 309 pages → 3 257 extraits**, pour **0,025 $** et 109 secondes.
- Répond en français ou en anglais, sur un corpus entièrement anglais.
- Cite ses sources, et n'affiche que celles qu'il a réellement utilisées.
- Se mesure sur un jeu de 25 questions de référence, à chaque modification.

## Stack

| Brique | Choix |
|---|---|
| Corpus | [n8n-docs](https://github.com/n8n-io/n8n-docs) (markdown) |
| Embeddings | OpenAI `text-embedding-3-small`, réduit à **512 dimensions** |
| Base vectorielle | PostgreSQL + **pgvector** (Supabase), index HNSW |
| Recherche | **hybride** : vectorielle + plein texte, fusionnées par RRF pondéré |
| Génération | **Claude Haiku 4.5** |
| Démo web | Next.js 16, déployée sur Vercel |

## L'essayer

```bash
git clone https://github.com/n8n-io/n8n-docs.git ../rag-n8n-corpus   # le corpus
npm install
cp .env.example .env        # renseigner DATABASE_URL, OPENAI_API_KEY, ANTHROPIC_API_KEY
npm run migrer              # crée les tables et les index
npm run ingerer             # indexe le corpus (~2 min, ~0,03 $)
node src/migrer.mjs --index # construit l'index vectoriel HNSW
```

Puis :

```bash
node src/rechercher.mjs "how do I loop over items in the Code node"
node src/repondre.mjs "comment relancer une exécution qui a échoué ?"
node src/evaluer.mjs                # évalue la récupération — gratuit
node src/evaluer.mjs --generation   # évalue aussi citations et abstention
```

---

## Résultats de l'évaluation

25 questions de référence : 22 dont on connaît la page attendue, 3 hors documentation dont la bonne réponse est un refus.

**Récupération** — la bonne page remonte-t-elle, et à quel rang ?

| Mode | rappel@3 | rappel@10 | MRR |
|---|---|---|---|
| **Hybride pondéré** | 82 % | **100 %** | **0,698** |
| Vectoriel seul | 77 % | 100 % | 0,671 |
| Plein texte seul | 32 % | 32 % | 0,242 |

**Génération** (Claude Haiku 4.5)

| Mesure | Résultat |
|---|---|
| Citations correctes | 19/22 — **86 %** |
| Réponses sans aucune source | **0/22** |
| Abstention sur questions hors corpus | **3/3 — 100 %** |
| Latence médiane | 4,7 s |

### Ce que la mesure a changé

Deux décisions techniques ont été prises à l'envers avant d'être corrigées par les chiffres. C'est l'intérêt d'évaluer : ces deux erreurs étaient invisibles à la lecture du code.

**1. La recherche hybride dégradait le résultat.** À poids égal entre vectoriel et plein texte (le RRF standard), le rappel@10 tombait à 91 % contre 100 % pour le vectoriel seul : le plein texte remontait du bruit qui poussait de bonnes pages hors du top-10. Il a fallu le pondérer à 0,3 pour qu'il apporte un gain — et le gain porte sur le **classement** (MRR 0,671 → 0,698), pas sur la couverture.

Au passage, l'hypothèse de départ était fausse : « la recherche vectorielle rate les identifiants exacts comme `SPLIT_IN_BATCHES` » ne se vérifie pas sur ce corpus, où le vectoriel seul atteint 100 % y compris sur les questions à identifiant.

**2. La récupération avait raison, la réponse avait tort.** Le rappel@10 était à 100 % mais les citations justes à 82 % : seuls 8 extraits étaient transmis au modèle, alors que le rappel@5 n'est que de 82 %. Des pages correctement trouvées aux rangs 9-10 n'atteignaient jamais le modèle. En passant à 10 extraits : 86 % de citations justes, et plus aucune réponse sans source.

### Ce que ces chiffres ne disent pas

- **25 questions, c'est un garde-fou, pas une preuve statistique.** L'intervalle de confiance sur 22 questions est large. Ce jeu détecte une régression franche ; il ne départage pas deux réglages proches.
- **Le taux de citations justes est un plancher.** Sur au moins une question, le système cite une page *plus* pertinente que celle attendue dans le jeu de référence (`handle-rate-limits/` au lieu de la page sur les boucles) et est comptée en échec. Le chiffre réel est meilleur que 86 % — il n'a pas été relevé pour autant.
- **Les poids 0,5 / 0,3 / 0,15 donnent le même résultat**, ce qui indique un plateau plutôt qu'un réglage ajusté après coup sur ce jeu précis. C'est rassurant, pas démonstratif.

---

## Ce qui rend le pipeline exploitable

La partie qui distingue une démo d'un système qu'on peut confier à un client :

- **Idempotence** — le contenu de chaque extrait porte un hash sous contrainte d'unicité. Relancer l'ingestion ne re-facture aucun embedding et ne duplique rien (vérifié : second passage, 0 appel API, 0,00 $).
- **Reprise** — l'écriture se fait lot par lot ; une coupure au 8 000ᵉ extrait n'oblige pas à tout refaire, il suffit de relancer.
- **Purge** — les extraits que plus aucune page ne produit sont supprimés à chaque passage complet. Sans ça, le moteur finit par citer des passages qui n'existent plus à l'URL indiquée.
- **Journalisation** — chaque exécution laisse une ligne dans `rag_runs` : compteurs, coût, et détail des incidents.
- **Tolérance aux pannes** — un fichier illisible ou un lot refusé par l'API est journalisé sans interrompre les 3 000 autres ; les erreurs 429 et 5xx sont reprises avec un délai exponentiel.

## Structure

```
sql/001_rag.sql        schéma : extraits, embeddings 512d, index HNSW + plein texte, journal
sql/002_demo.sql       tables de la démo publique : cap quotidien, journal des questions
src/decouper.mjs       découpage hiérarchique du markdown, fil d'ariane, blocs de code préservés
src/embeddings.mjs     appels OpenAI par lots, reprises exponentielles
src/ingerer.mjs        pipeline d'ingestion : idempotence, reprise, purge, journal
src/rechercher.mjs     recherche hybride (vectoriel + plein texte, RRF pondéré)
src/repondre.mjs       génération contrainte avec citations
src/evaluer.mjs        évaluation : rappel@k, MRR, citations, abstention
eval/questions.json    jeu de référence, 25 questions annotées
```

## Choix techniques, et pourquoi

**Embeddings en 512 dimensions plutôt que 1536.** `text-embedding-3-small` supporte la réduction nativement. L'empreinte disque passe d'environ 90 Mo à 30 Mo, ce qui compte sur un Supabase gratuit plafonné à 500 Mo et déjà partagé avec une autre application. Sur ce corpus, la perte de pertinence n'est pas mesurable — le rappel@10 est à 100 %.

**Découpage sur les titres, pas tous les N caractères.** Une page de documentation est déjà structurée ; couper au milieu d'une section produit des extraits qui ne répondent à rien. Chaque extrait est préfixé de son fil d'ariane (`Code node > Usage > …`), sans quoi un paragraphe disant « cliquez sur Add option » ne parle de rien une fois sorti de sa page.

**Le prompt caching ne sert à rien ici, et c'est assumé.** Les instructions pèsent 311 tokens, sous le minimum cacheable de 512. Le marqueur est en place et l'ordre du prompt est correct — contenu stable avant contenu variable — mais `cache_read_input_tokens` reste à 0. Il prendra effet si le prompt grossit ; aujourd'hui il n'économise rien, et le prétendre serait faux.

## Ce que ce projet n'est pas

Un projet personnel, conçu et développé de bout en bout, pas une commande client. Il est en production et vous pouvez l'essayer maintenant. La documentation interrogée appartient à n8n et reste consultable sur [docs.n8n.io](https://docs.n8n.io) ; ce dépôt n'est ni affilié à n8n, ni endossé par n8n.

## Licence

MIT — voir [LICENSE](LICENSE).

---

Construit par [Noriax](https://noriax.fr). Pour un besoin similaire (assistant documentaire, support client sur base de connaissances, recherche interne) : [gregoire@noriax.fr](mailto:gregoire@noriax.fr).
