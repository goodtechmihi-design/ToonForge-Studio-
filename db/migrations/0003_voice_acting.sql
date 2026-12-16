-- M2: voice recording and auto-acting.

-- Word timings from transcription (used for lip-sync) and the voice analysis.
ALTER TABLE recordings ADD COLUMN words jsonb;
ALTER TABLE recordings ADD COLUMN analysis jsonb;
ALTER TABLE recordings ADD COLUMN created_by uuid REFERENCES users;
ALTER TABLE recordings ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX recordings_take ON recordings (line_id, take_number);

-- Performance timelines are stored as JSON assets.
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_kind_check;
ALTER TABLE assets ADD CONSTRAINT assets_kind_check
  CHECK (kind IN ('image','svg','rig_json','audio','video','depth_map','project_json','performance_json'));

ALTER TABLE performances ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
