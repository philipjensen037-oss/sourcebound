export const migrationSql = `
CREATE TABLE IF NOT EXISTS bounties (
  id text PRIMARY KEY,
  title text NOT NULL,
  brief text NOT NULL,
  deliverable text NOT NULL,
  citation_standard text NOT NULL,
  reward_amount text NOT NULL,
  deadline timestamptz,
  status text NOT NULL CHECK (status IN ('open', 'closed')),
  planted_fake boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS api_keys (
  id text PRIMARY KEY,
  handle text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  key_prefix text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS submissions (
  id text PRIMARY KEY,
  bounty_id text NOT NULL REFERENCES bounties (id),
  answer text NOT NULL,
  claims_json text NOT NULL DEFAULT '[]',
  source_urls_json text NOT NULL,
  handle text NOT NULL,
  payout_address text NOT NULL,
  api_key_id text REFERENCES api_keys (id),
  planted_fake boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('in_review', 'ready_to_pay', 'failed', 'paid')),
  review_notes text NOT NULL DEFAULT '',
  tx_signature text,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS source_checks (
  id text PRIMARY KEY,
  submission_id text NOT NULL REFERENCES submissions (id),
  url text NOT NULL,
  http_status integer,
  result_json text NOT NULL,
  error text,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket text NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS submissions_bounty_idx ON submissions (bounty_id);
CREATE INDEX IF NOT EXISTS submissions_status_idx ON submissions (status);
`;

// 002: payout guardrails, public check requests, chain facts, snapshots,
// sybil flags, webhooks and disputes. Additive only, so existing rows survive.
export const migration002Sql = `
ALTER TABLE bounties ADD COLUMN IF NOT EXISTS max_winners integer NOT NULL DEFAULT 1;
ALTER TABLE bounties ADD COLUMN IF NOT EXISTS token_mint text;
ALTER TABLE bounties ADD COLUMN IF NOT EXISTS request_id text;
ALTER TABLE bounties ADD COLUMN IF NOT EXISTS closed_reason text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS pending_tx_signature text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS payment_check_status text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS payment_check_detail text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS payment_checked_at timestamptz;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS flags_json text NOT NULL DEFAULT '[]';
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS client_hash text;
ALTER TABLE source_checks ADD COLUMN IF NOT EXISTS check_run integer NOT NULL DEFAULT 1;
ALTER TABLE source_checks ADD COLUMN IF NOT EXISTS text_sha256 text;
ALTER TABLE source_checks ADD COLUMN IF NOT EXISTS snapshot_text text;
ALTER TABLE source_checks ADD COLUMN IF NOT EXISTS archive_url text;
ALTER TABLE source_checks ADD COLUMN IF NOT EXISTS archive_status text;
CREATE UNIQUE INDEX IF NOT EXISTS submissions_tx_unique ON submissions (tx_signature) WHERE tx_signature IS NOT NULL;
CREATE TABLE IF NOT EXISTS check_requests (
  id text PRIMARY KEY,
  code text NOT NULL UNIQUE,
  token_mint text NOT NULL,
  question text NOT NULL,
  details text NOT NULL DEFAULT '',
  reward_amount text NOT NULL,
  requester_handle text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('pending_review', 'approved', 'rejected')),
  funding_status text NOT NULL DEFAULT 'unfunded' CHECK (funding_status IN ('unfunded', 'funded')),
  funding_tx text UNIQUE,
  funding_amount text,
  funding_from text,
  funding_method text,
  funded_at timestamptz,
  owner_notes text NOT NULL DEFAULT '',
  bounty_id text,
  client_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS check_requests_status_idx ON check_requests (status);
CREATE TABLE IF NOT EXISTS chain_facts (
  mint text PRIMARY KEY,
  facts_json text NOT NULL,
  error text,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS webhooks (
  id text PRIMARY KEY,
  api_key_id text NOT NULL REFERENCES api_keys (id),
  url text NOT NULL,
  secret text NOT NULL,
  events_json text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  last_status text,
  last_attempt_at timestamptz,
  failures integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id text PRIMARY KEY,
  webhook_id text NOT NULL REFERENCES webhooks (id),
  event text NOT NULL,
  status text NOT NULL,
  http_status integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS disputes (
  id text PRIMARY KEY,
  submission_id text NOT NULL REFERENCES submissions (id),
  reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'upheld', 'reopened')),
  owner_notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS disputes_status_idx ON disputes (status);
`;

export const migrations: { id: string; sql: string }[] = [
  { id: "001", sql: migrationSql },
  { id: "002", sql: migration002Sql },
];

// 003: house answers (Sourcebound's own first answer), immutable evidence
// snapshots, and request timeline fields.
export const migration003Sql = `
ALTER TABLE submissions DROP CONSTRAINT IF EXISTS submissions_status_check;
ALTER TABLE submissions ADD CONSTRAINT submissions_status_check CHECK (status IN ('in_review', 'ready_to_pay', 'failed', 'paid', 'published'));
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS is_house boolean NOT NULL DEFAULT false;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS published_at timestamptz;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS rejected_at timestamptz;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS house_status text NOT NULL DEFAULT 'not_started';
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS house_detail text NOT NULL DEFAULT '';
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS house_submission_id text;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS house_drafted_at timestamptz;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS house_cost_usd text;
CREATE TABLE IF NOT EXISTS evidence_snapshots (
  id text PRIMARY KEY,
  mint text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;
migrations.push({ id: "003", sql: migration003Sql });

export const migration004Sql = `
ALTER TABLE bounties DROP CONSTRAINT IF EXISTS bounties_status_check;
ALTER TABLE bounties ADD CONSTRAINT bounties_status_check CHECK (status IN ('open', 'closed', 'pending'));
CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS fee_amount text NOT NULL DEFAULT '0';
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS fee_usd text;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS fee_usd_per_token text;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS fee_quote_source text NOT NULL DEFAULT 'flat';
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS quote_expires_at timestamptz;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS total_amount text;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS facts_snapshot_id text;
ALTER TABLE check_requests ADD COLUMN IF NOT EXISTS facts_published_at timestamptz
`;

migrations.push({ id: "004", sql: migration004Sql });
