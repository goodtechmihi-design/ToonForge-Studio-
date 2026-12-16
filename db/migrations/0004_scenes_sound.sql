-- M3: scenes, backgrounds and the sound library.

-- Stable keys for library sounds and preset backgrounds so seeding is idempotent.
ALTER TABLE sound_items ADD COLUMN key text UNIQUE;
ALTER TABLE backgrounds ADD COLUMN key text UNIQUE;
ALTER TABLE backgrounds ADD COLUMN status text NOT NULL DEFAULT 'ready' CHECK (status IN ('queued','ready','blocked','failed'));
ALTER TABLE backgrounds ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
-- A queued text-to-background has no image yet.
ALTER TABLE backgrounds ALTER COLUMN image_asset_id DROP NOT NULL;
ALTER TABLE backgrounds ADD CONSTRAINT backgrounds_ready_has_image CHECK (status <> 'ready' OR image_asset_id IS NOT NULL);
CREATE INDEX ON backgrounds (workspace_id, created_at DESC);
CREATE INDEX ON sound_items (type, tier);

-- Lip-sync mouth positions on the rig's sprites, set in Rig Review (defaults come from the body type).
ALTER TABLE character_rigs ADD COLUMN anchors jsonb;
