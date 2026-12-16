-- Body types: adults, young adults, teens and children of any gender.
ALTER TABLE characters
  ADD COLUMN body_type text NOT NULL DEFAULT 'man'
  CHECK (body_type IN ('man','woman','young_man','young_woman','teen_boy','teen_girl','boy','girl'));
