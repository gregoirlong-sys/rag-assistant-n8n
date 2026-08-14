-- ──────────────────────────────────────────────────────────────
-- Schema du RAG n8n — Supabase / Postgres + pgvector
--
-- Choix assumes, expliques dans le README :
--  · embeddings en 512 dimensions (et non 1536) : text-embedding-3-small
--    supporte nativement la reduction, l'ecart de pertinence est marginal
--    et l'empreinte disque passe de ~90 Mo a ~30 Mo, ce qui compte sur un
--    Supabase gratuit plafonne a 500 Mo deja partage avec le chat du site.
--  · hash unique sur le contenu : l'ingestion est idempotente, un second
--    passage ne re-facture aucun embedding.
--  · colonne tsvector generee : la recherche est hybride (vecteur + plein
--    texte), le plein texte rattrape les noms exacts de noeuds et d'options
--    que la recherche semantique manque regulierement.
-- ──────────────────────────────────────────────────────────────

create extension if not exists vector;

create table if not exists rag_chunks (
  id          bigserial primary key,
  chemin      text        not null,           -- chemin relatif dans le corpus
  url         text        not null,           -- URL publique docs.n8n.io correspondante
  titre       text,                           -- titre de la page
  fil         text,                           -- fil d'ariane des titres, ex "Integrations > Core nodes > Code"
  contenu     text        not null,
  hash        text        not null unique,    -- sha256(url + contenu) — idempotence
  nb_tokens   integer     not null,
  embedding   vector(512),
  source      text        not null default 'docs',  -- 'docs' | 'forum'
  cree_le     timestamptz not null default now()
);

-- Recherche plein texte (corpus anglophone)
alter table rag_chunks
  add column if not exists recherche tsvector
  generated always as (to_tsvector('english', contenu)) stored;

create index if not exists rag_chunks_recherche_idx on rag_chunks using gin (recherche);
create index if not exists rag_chunks_chemin_idx    on rag_chunks (chemin);

-- Index vectoriel HNSW (cosinus). Cree apres l'ingestion dans migrer.mjs :
-- construire l'index sur une table vide puis inserer est plus lent que l'inverse.
-- create index rag_chunks_embedding_idx on rag_chunks using hnsw (embedding vector_cosine_ops);

-- ──────────────────────────────────────────────────────────────
-- Journal des ingestions : ce que regarde une agence pour savoir
-- si le pipeline est exploitable ou juste demontrable.
-- ──────────────────────────────────────────────────────────────

create table if not exists rag_runs (
  id                bigserial primary key,
  demarre_le        timestamptz not null default now(),
  termine_le        timestamptz,
  statut            text        not null default 'en_cours',  -- en_cours | termine | echec
  fichiers_lus      integer     not null default 0,
  chunks_produits   integer     not null default 0,
  chunks_inseres    integer     not null default 0,
  chunks_sautes     integer     not null default 0,
  echecs            integer     not null default 0,
  tokens_embeddes   bigint      not null default 0,
  cout_usd          numeric(10,5) not null default 0,
  detail_echecs     jsonb       not null default '[]'::jsonb
);
