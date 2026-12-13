-- Tunako CRM: the data model. Plain tables, text ids (uuid strings), jsonb only for what is read whole
-- (addresses, emails, custom values). The outbox and the inbox are the kit's own tables.

-- Admin settings, connectors and remembered import mappings: one JSON value per key.
CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);

-- The CRM's view of an ID group: its role in the CRM and who its accounts are visible to.
CREATE TABLE crm_teams (
  team_id text PRIMARY KEY,
  role text NOT NULL DEFAULT 'none' CHECK (role IN ('admin', 'manager', 'sales', 'reader', 'none')),
  account_visibility text NOT NULL DEFAULT 'team' CHECK (account_visibility IN ('team', 'organization')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Every person the CRM has met (a salesperson, an owner): a name for the screens, an active flag.
CREATE TABLE profiles (
  user_id text PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pipelines (
  id text PRIMARY KEY,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0
);

CREATE TABLE stages (
  id text PRIMARY KEY,
  pipeline_id text NOT NULL REFERENCES pipelines ON DELETE CASCADE,
  name text NOT NULL,
  probability integer NOT NULL CHECK (probability BETWEEN 0 AND 100),
  kind text NOT NULL CHECK (kind IN ('open', 'won', 'lost')),
  position integer NOT NULL,
  task_title text,
  task_due_days integer,
  create_deposit_invoice boolean NOT NULL DEFAULT false
);
CREATE INDEX stages_pipeline ON stages (pipeline_id, position);

CREATE TABLE reasons (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('win', 'loss')),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  position integer NOT NULL DEFAULT 0
);

CREATE TABLE custom_fields (
  id text PRIMARY KEY,
  object text NOT NULL CHECK (object IN ('account', 'contact', 'opportunity', 'lead')),
  key text NOT NULL,
  label text NOT NULL,
  type text NOT NULL CHECK (type IN ('text', 'number', 'date', 'list', 'checkbox')),
  options jsonb NOT NULL DEFAULT '[]',
  view_record boolean NOT NULL DEFAULT true,
  view_list boolean NOT NULL DEFAULT false,
  view_mobile boolean NOT NULL DEFAULT false,
  position integer NOT NULL DEFAULT 0,
  UNIQUE (object, key)
);

CREATE TABLE imports (
  id text PRIMARY KEY,
  type text NOT NULL,
  status text NOT NULL DEFAULT 'uploaded',
  file_name text NOT NULL,
  size_bytes integer NOT NULL,
  delimiter text NOT NULL,
  encoding text NOT NULL,
  headers jsonb NOT NULL,
  data jsonb NOT NULL,
  mapping jsonb,
  duplicates jsonb NOT NULL DEFAULT '[]',
  default_decision text NOT NULL DEFAULT 'keep-existing',
  decisions jsonb NOT NULL DEFAULT '{}',
  report jsonb,
  progress integer,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE accounts (
  id text PRIMARY KEY,
  name text NOT NULL,
  siren text,
  vat_number text,
  sector text,
  legal_form text,
  address jsonb NOT NULL DEFAULT '{}',
  billing_address jsonb NOT NULL DEFAULT '{}',
  billing_email text,
  phone text,
  website text,
  owner_id text NOT NULL,
  team_id text NOT NULL,
  tags text[] NOT NULL DEFAULT '{}',
  custom jsonb NOT NULL DEFAULT '{}',
  client_since date,
  drive_folder_id text,
  drive_folder_urn text,
  invoicerr_customer_ref text,
  invoicerr_customer_url text,
  unpaid jsonb,
  origin text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'import', 'lead', 'invoicerr')),
  import_id text REFERENCES imports ON DELETE SET NULL,
  last_activity_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX accounts_siren ON accounts (siren) WHERE siren IS NOT NULL;
CREATE INDEX accounts_vat ON accounts (lower(vat_number)) WHERE vat_number IS NOT NULL;
CREATE INDEX accounts_name ON accounts (lower(name));
CREATE UNIQUE INDEX accounts_invoicerr ON accounts (invoicerr_customer_ref) WHERE invoicerr_customer_ref IS NOT NULL;

-- Explicit shares: a person or an ID group, reader or editor. The owning team is implied.
CREATE TABLE account_shares (
  account_id text NOT NULL REFERENCES accounts ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('user', 'team')),
  subject_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('reader', 'editor')),
  PRIMARY KEY (account_id, kind, subject_id)
);

-- Two accounts a person said are not the same (stored with the smaller id first).
CREATE TABLE duplicate_dismissals (
  a text NOT NULL,
  b text NOT NULL,
  by text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (a, b)
);

CREATE TABLE contacts (
  id text PRIMARY KEY,
  first_name text,
  last_name text NOT NULL,
  job_title text,
  role text CHECK (role IN ('decision_maker', 'prescriber', 'user', 'other')),
  account_id text REFERENCES accounts ON DELETE SET NULL,
  emails jsonb NOT NULL DEFAULT '[]',
  phones jsonb NOT NULL DEFAULT '[]',
  address jsonb NOT NULL DEFAULT '{}',
  owner_id text NOT NULL,
  team_id text NOT NULL,
  tags text[] NOT NULL DEFAULT '{}',
  custom jsonb NOT NULL DEFAULT '{}',
  mail_book_synced boolean NOT NULL DEFAULT false,
  mail_contact_id text,
  origin text NOT NULL DEFAULT 'manual',
  import_id text REFERENCES imports ON DELETE SET NULL,
  last_activity_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_account ON contacts (account_id);

CREATE TABLE leads (
  id text PRIMARY KEY,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'converted', 'dismissed')),
  source text NOT NULL CHECK (source IN ('form', 'mail', 'booking', 'manual')),
  source_urn text,
  source_label text,
  name text,
  company text,
  email text,
  phone text,
  message text,
  appointment_at timestamptz,
  owner_id text NOT NULL,
  team_id text NOT NULL,
  custom jsonb NOT NULL DEFAULT '{}',
  received_at timestamptz NOT NULL DEFAULT now(),
  converted jsonb,
  dismissed_reason text,
  idempotency_key text UNIQUE
);
CREATE INDEX leads_status ON leads (status, received_at DESC);

CREATE TABLE opportunities (
  id text PRIMARY KEY,
  name text NOT NULL,
  account_id text REFERENCES accounts ON DELETE SET NULL,
  pipeline_id text NOT NULL REFERENCES pipelines,
  stage_id text NOT NULL REFERENCES stages,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'won', 'lost')),
  amount numeric(14, 2) NOT NULL CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'EUR',
  tax_rate numeric(5, 2),
  probability_override integer CHECK (probability_override BETWEEN 0 AND 100),
  expected_close_on date NOT NULL,
  closed_on date,
  owner_id text NOT NULL,
  team_id text NOT NULL,
  product text,
  source text,
  custom jsonb NOT NULL DEFAULT '{}',
  reason_id text REFERENCES reasons,
  reason_note text,
  drive_folder_id text,
  drive_folder_urn text,
  sign_request_urn text,
  lead_id text,
  follow_up jsonb,
  last_activity_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX opportunities_account ON opportunities (account_id);
CREATE INDEX opportunities_stage ON opportunities (pipeline_id, stage_id, status);

CREATE TABLE opportunity_contacts (
  opportunity_id text NOT NULL REFERENCES opportunities ON DELETE CASCADE,
  contact_id text NOT NULL REFERENCES contacts ON DELETE CASCADE,
  role text CHECK (role IN ('decision_maker', 'prescriber', 'user', 'other')),
  position integer NOT NULL DEFAULT 0,
  PRIMARY KEY (opportunity_id, contact_id)
);

-- When an opportunity entered each stage: the stage track and the conversion report read it.
CREATE TABLE stage_history (
  id bigserial PRIMARY KEY,
  opportunity_id text NOT NULL REFERENCES opportunities ON DELETE CASCADE,
  stage_id text NOT NULL,
  entered_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stage_history_opp ON stage_history (opportunity_id, id);

-- The quote, its internal validation, its signature and its deposit invoice, as Invoicerr and Sign told them.
CREATE TABLE opportunity_billing (
  opportunity_id text PRIMARY KEY REFERENCES opportunities ON DELETE CASCADE,
  quote jsonb,
  validation jsonb,
  signature jsonb,
  deposit jsonb
);

-- What the CRM stores on a timeline: notes, call and visit reports, and the facts other apps told it.
CREATE TABLE activities (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('note', 'call', 'visit', 'task', 'document', 'quote', 'signature', 'invoice', 'stage', 'system')),
  title text NOT NULL,
  text text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  author_id text,
  attachments jsonb NOT NULL DEFAULT '[]',
  subject_urn text,
  account_id text REFERENCES accounts ON DELETE CASCADE,
  contact_id text REFERENCES contacts ON DELETE CASCADE,
  opportunity_id text REFERENCES opportunities ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activities_account ON activities (account_id, occurred_at DESC);
CREATE INDEX activities_contact ON activities (contact_id, occurred_at DESC);
CREATE INDEX activities_opportunity ON activities (opportunity_id, occurred_at DESC);

CREATE TABLE views (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  name text NOT NULL,
  object text NOT NULL CHECK (object IN ('account', 'contact', 'opportunity')),
  filters jsonb NOT NULL DEFAULT '{}',
  columns jsonb NOT NULL DEFAULT '[]',
  sort text,
  shared_team_id text
);

CREATE TABLE reassignments (
  id text PRIMARY KEY,
  from_user_id text NOT NULL,
  to_user_id text NOT NULL,
  reason text NOT NULL DEFAULT 'manual',
  counts jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  by text NOT NULL,
  dry_run boolean NOT NULL DEFAULT false
);

CREATE TABLE audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  actor_id text NOT NULL,
  subject text,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit (id DESC);

-- Invoicerr answers kept five minutes per account (the billing panel).
CREATE TABLE billing_cache (
  account_id text PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
  fetched_at timestamptz NOT NULL,
  data jsonb NOT NULL
);

-- The proposal of a company register, kept an hour so that "apply" can check it did not change.
CREATE TABLE enrichment_proposals (
  account_id text PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
  proposal jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
