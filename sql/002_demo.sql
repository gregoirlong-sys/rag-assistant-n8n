-- ──────────────────────────────────────────────────────────────
-- Tables de la demo publique noriax.fr/demo/assistant-n8n
--
-- Deux besoins, deux tables :
--  · un cap quotidien, parce qu'une demo publique branchee sur une API
--    payante sans plafond est une facture qui attend de se produire ;
--  · un journal des questions, qui sert a la fois de preuve d'usage et de
--    matiere pour elargir le jeu d'evaluation avec de vraies questions.
-- Aucune donnee personnelle : l'IP est hachee, jamais stockee en clair.
-- ──────────────────────────────────────────────────────────────

create table if not exists rag_demo_compteurs (
  jour            date primary key default current_date,
  nb_questions    integer not null default 0
);

create table if not exists rag_demo_journal (
  id            bigserial primary key,
  question      text        not null,
  langue        text        not null,          -- 'fr' | 'en'
  nb_sources    integer     not null default 0,
  a_refuse      boolean     not null default false,  -- le modele s'est-il abstenu
  latence_ms    integer,
  tokens_in     integer,
  tokens_out    integer,
  ip_hash       text,
  cree_le       timestamptz not null default now()
);

create index if not exists rag_demo_journal_cree_le_idx on rag_demo_journal (cree_le desc);
