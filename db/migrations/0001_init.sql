-- ToonForge Studio Phase 1 schema (see blueprint section 2)
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS vector;

-- IDENTITY
CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           citext UNIQUE NOT NULL,
  password_hash   text,
  display_name    text NOT NULL,
  experience      text CHECK (experience IN ('beginner','intermediate','pro')),
  pro_mode        boolean NOT NULL DEFAULT false,
  theme           text NOT NULL DEFAULT 'system' CHECK (theme IN ('light','dark','system')),
  onboarding_done boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_identities (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  provider     text NOT NULL CHECK (provider IN ('google','apple')),
  provider_uid text NOT NULL,
  UNIQUE (provider, provider_uid)
);

CREATE TABLE sessions (
  id          text PRIMARY KEY,               -- sha256 of the cookie token
  user_id     uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sessions (user_id);

CREATE TABLE workspaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  owner_id   uuid NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id uuid REFERENCES workspaces ON DELETE CASCADE,
  user_id      uuid REFERENCES users ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('owner','admin','writer','voice_actor','animator','viewer')),
  PRIMARY KEY (workspace_id, user_id)
);

-- BILLING
CREATE TABLE plans (
  id                    text PRIMARY KEY,
  name                  text NOT NULL,
  price_month_cents     int  NOT NULL,
  price_year_cents      int,
  max_resolution        int  NOT NULL,
  max_characters        int,
  export_minutes_month  int,
  watermark             boolean NOT NULL,
  sound_tier            text NOT NULL CHECK (sound_tier IN ('limited','core','full')),
  features              jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE subscriptions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id             uuid NOT NULL REFERENCES workspaces,
  plan_id                  text NOT NULL REFERENCES plans,
  status                   text NOT NULL CHECK (status IN ('trialing','active','past_due','canceled','expired')),
  interval                 text NOT NULL CHECK (interval IN ('month','year','trial')),
  provider                 text NOT NULL DEFAULT 'stripe' CHECK (provider IN ('stripe','apple','google')),
  provider_customer_id     text,
  provider_subscription_id text UNIQUE,
  current_period_start     timestamptz NOT NULL,
  current_period_end       timestamptz NOT NULL,
  cancel_at_period_end     boolean NOT NULL DEFAULT false,
  created_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON subscriptions (workspace_id);

CREATE TABLE usage_ledger (
  id           bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces,
  meter        text NOT NULL CHECK (meter IN ('export_seconds','ai_credits')),
  delta        int  NOT NULL,
  reason       text NOT NULL,
  ref_id       uuid,
  period_start timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON usage_ledger (workspace_id, meter, period_start);

CREATE TABLE billing_events (
  provider_event_id text PRIMARY KEY,
  type              text NOT NULL,
  payload           jsonb NOT NULL,
  processed_at      timestamptz
);

-- ASSETS & SAFETY
CREATE TABLE licenses (
  id         text PRIMARY KEY,
  summary    text NOT NULL,
  commercial boolean NOT NULL
);

CREATE TABLE assets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces,
  kind         text NOT NULL CHECK (kind IN ('image','svg','rig_json','audio','video','depth_map','project_json')),
  storage_key  text NOT NULL,
  mime         text NOT NULL,
  bytes        bigint,
  width int, height int, duration_ms int,
  origin       text NOT NULL CHECK (origin IN ('user_upload','user_drawn','ai_generated','library','system')),
  license_id   text NOT NULL REFERENCES licenses,
  moderation   text NOT NULL DEFAULT 'pending' CHECK (moderation IN ('pending','approved','flagged','blocked')),
  uploaded     boolean NOT NULL DEFAULT false,
  created_by   uuid REFERENCES users,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON assets (workspace_id);

CREATE TABLE moderation_checks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces,
  subject_type text NOT NULL,
  subject_id   uuid,
  check_type   text NOT NULL CHECK (check_type IN ('prompt_ip','output_similarity','content_policy','voice_consent')),
  verdict      text NOT NULL CHECK (verdict IN ('pass','review','block')),
  score        real,
  details      jsonb,
  reviewed_by  uuid REFERENCES users,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON moderation_checks (verdict, created_at);

CREATE TABLE protected_references (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label     text NOT NULL,
  aliases   text[] NOT NULL DEFAULT '{}',
  embedding vector(768),
  active    boolean NOT NULL DEFAULT true
);

-- CHARACTERS
CREATE TABLE characters (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces,
  name               text NOT NULL,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','rigging','ready','failed','blocked')),
  bio                jsonb NOT NULL DEFAULT '{}',
  current_rig_id     uuid,
  identity_embedding vector(768),
  default_voice      jsonb,
  thumbnail_asset_id uuid REFERENCES assets,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz
);
CREATE INDEX ON characters (workspace_id) WHERE deleted_at IS NULL;

CREATE TABLE character_designs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  character_id     uuid NOT NULL REFERENCES characters ON DELETE CASCADE,
  mode             text NOT NULL CHECK (mode IN ('describe','draw','hybrid')),
  prompt           text,
  sketch_asset_id  uuid REFERENCES assets,
  parent_design_id uuid REFERENCES character_designs,
  status           text NOT NULL CHECK (status IN ('queued','generating','ready','blocked','failed')),
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE design_options (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  design_id uuid NOT NULL REFERENCES character_designs ON DELETE CASCADE,
  idx       smallint NOT NULL,
  asset_id  uuid NOT NULL REFERENCES assets,
  selected  boolean NOT NULL DEFAULT false,
  UNIQUE (design_id, idx)
);

CREATE TABLE character_rigs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  character_id     uuid NOT NULL REFERENCES characters ON DELETE CASCADE,
  version          int  NOT NULL,
  template         text NOT NULL,
  source_option_id uuid REFERENCES design_options,
  rig_asset_id     uuid NOT NULL REFERENCES assets,
  views            text[] NOT NULL,
  visemes          text[] NOT NULL,
  approved_at      timestamptz,
  UNIQUE (character_id, version)
);
ALTER TABLE characters ADD FOREIGN KEY (current_rig_id) REFERENCES character_rigs;

CREATE TABLE character_sheets (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rig_id   uuid NOT NULL REFERENCES character_rigs ON DELETE CASCADE,
  kind     text NOT NULL CHECK (kind IN ('turnaround','expressions')),
  asset_id uuid NOT NULL REFERENCES assets
);

-- SETS & SOUND
CREATE TABLE backgrounds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid REFERENCES workspaces,
  name           text NOT NULL,
  source         text NOT NULL CHECK (source IN ('preset','ai_generated','drawn','upload')),
  prompt         text,
  aspect         text NOT NULL CHECK (aspect IN ('16:9','9:16','wide')),
  image_asset_id uuid NOT NULL REFERENCES assets,
  depth_asset_id uuid REFERENCES assets,
  floor_line     jsonb,
  tags           text[] NOT NULL DEFAULT '{}',
  min_plan       text REFERENCES plans
);

CREATE TABLE props (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces,
  name         text NOT NULL,
  source       text NOT NULL CHECK (source IN ('preset','ai_generated','drawn','upload')),
  asset_id     uuid NOT NULL REFERENCES assets,
  tags         text[] NOT NULL DEFAULT '{}'
);

CREATE TABLE sound_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces,
  type         text NOT NULL CHECK (type IN ('sfx','bed','music')),
  category     text NOT NULL,
  name         text NOT NULL,
  tags         text[] NOT NULL DEFAULT '{}',
  asset_id     uuid NOT NULL REFERENCES assets,
  duration_ms  int NOT NULL,
  loopable     boolean NOT NULL DEFAULT false,
  sync_event   text,
  tier         text NOT NULL CHECK (tier IN ('limited','core','full')),
  pack_id      text,
  search_tsv   tsvector
);
CREATE INDEX ON sound_items USING gin (search_tsv);
CREATE FUNCTION sound_items_tsv() RETURNS trigger AS $$
BEGIN
  NEW.search_tsv := to_tsvector('english', NEW.name || ' ' || NEW.category || ' ' || array_to_string(NEW.tags, ' '));
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER sound_items_tsv BEFORE INSERT OR UPDATE ON sound_items FOR EACH ROW EXECUTE FUNCTION sound_items_tsv();

-- PROJECTS & TIMELINE
CREATE TABLE projects (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces,
  title              text NOT NULL,
  form               text NOT NULL CHECK (form IN ('short','long')),
  aspect             text NOT NULL CHECK (aspect IN ('9:16','16:9')),
  fps                smallint NOT NULL DEFAULT 24,
  template           text,
  season_id          uuid,
  episode_number     int,
  revision           bigint NOT NULL DEFAULT 0,
  thumbnail_asset_id uuid REFERENCES assets,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz
);
CREATE INDEX ON projects (workspace_id, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE project_cast (
  project_id   uuid REFERENCES projects ON DELETE CASCADE,
  character_id uuid REFERENCES characters,
  rig_id       uuid NOT NULL REFERENCES character_rigs,
  voice        jsonb,
  PRIMARY KEY (project_id, character_id)
);

CREATE TABLE scenes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  position      int  NOT NULL,
  name          text NOT NULL,
  background_id uuid REFERENCES backgrounds,
  lighting      text NOT NULL DEFAULT 'day' CHECK (lighting IN ('day','night','sunset','rain','flashback')),
  duration_ms   int  NOT NULL DEFAULT 5000,
  act           text
);
CREATE INDEX ON scenes (project_id, position);

CREATE TABLE tracks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scene_id     uuid NOT NULL REFERENCES scenes ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('camera','character','dialogue','sfx','bed','music','caption')),
  character_id uuid REFERENCES characters,
  position     int  NOT NULL,
  muted        boolean NOT NULL DEFAULT false,
  locked       boolean NOT NULL DEFAULT false,
  gain_db      real NOT NULL DEFAULT 0
);
CREATE INDEX ON tracks (scene_id);

CREATE TABLE clips (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  track_id    uuid NOT NULL REFERENCES tracks ON DELETE CASCADE,
  start_ms    int  NOT NULL CHECK (start_ms >= 0),
  duration_ms int  NOT NULL CHECK (duration_ms > 0),
  kind        text NOT NULL CHECK (kind IN ('performance','action','placement','keyframes','sfx','bed','music','camera','caption')),
  ref_id      uuid,
  params      jsonb NOT NULL DEFAULT '{}',
  auto_source text
);
CREATE INDEX ON clips (track_id, start_ms);

CREATE TABLE lines (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id            uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  scene_id              uuid REFERENCES scenes ON DELETE SET NULL,
  character_id          uuid REFERENCES characters,
  position              int  NOT NULL,
  text                  text NOT NULL,
  direction             text,
  selected_recording_id uuid
);
CREATE INDEX ON lines (project_id, position);

CREATE TABLE recordings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line_id        uuid REFERENCES lines ON DELETE SET NULL,
  workspace_id   uuid NOT NULL REFERENCES workspaces,
  take_number    int  NOT NULL,
  source         text NOT NULL CHECK (source IN ('mic','upload','ai_voice')),
  raw_asset_id   uuid NOT NULL REFERENCES assets,
  clean_asset_id uuid REFERENCES assets,
  voice_effect   jsonb,
  duration_ms    int,
  transcript     text,
  status         text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','processing','ready','failed'))
);
ALTER TABLE lines ADD FOREIGN KEY (selected_recording_id) REFERENCES recordings;

CREATE TABLE performances (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recording_id        uuid NOT NULL REFERENCES recordings ON DELETE CASCADE,
  rig_id              uuid NOT NULL REFERENCES character_rigs,
  intensity           text NOT NULL DEFAULT 'normal' CHECK (intensity IN ('subtle','normal','exaggerated','extreme')),
  analysis            jsonb,
  track_data_asset_id uuid REFERENCES assets,
  status              text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','ready','failed')),
  UNIQUE (recording_id, rig_id, intensity)
);

CREATE TABLE project_snapshots (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  revision     bigint NOT NULL,
  label        text,
  doc          jsonb NOT NULL,                 -- MVP stores the snapshot inline; move to S3 when large
  created_by   uuid REFERENCES users,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON project_snapshots (project_id, created_at DESC);

-- JOBS & EXPORT (Postgres is the job queue in Phase 1: SELECT ... FOR UPDATE SKIP LOCKED)
CREATE TABLE jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces,
  type         text NOT NULL,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  priority     smallint NOT NULL DEFAULT 5,
  input        jsonb NOT NULL,
  output       jsonb,
  progress     real NOT NULL DEFAULT 0,
  attempts     smallint NOT NULL DEFAULT 0,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
CREATE INDEX jobs_queue ON jobs (priority, created_at) WHERE status = 'queued';
CREATE INDEX ON jobs (workspace_id, created_at DESC);

-- Notify listeners (API SSE) on every job change
CREATE FUNCTION jobs_notify() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('job_events', json_build_object(
    'id', NEW.id, 'workspace_id', NEW.workspace_id, 'type', NEW.type,
    'status', NEW.status, 'progress', NEW.progress)::text);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER jobs_notify AFTER INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_notify();

CREATE TABLE exports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES projects,
  snapshot_id     uuid NOT NULL REFERENCES project_snapshots,
  preset          text NOT NULL,
  aspect          text NOT NULL CHECK (aspect IN ('9:16','16:9')),
  height          int  NOT NULL,
  format          text NOT NULL DEFAULT 'mp4',
  watermark       boolean NOT NULL,
  duration_ms     int  NOT NULL,
  seconds_charged int  NOT NULL,
  job_id          uuid REFERENCES jobs,
  output_asset_id uuid REFERENCES assets,
  status          text NOT NULL CHECK (status IN ('queued','rendering','ready','failed')),
  created_at      timestamptz NOT NULL DEFAULT now()
);
