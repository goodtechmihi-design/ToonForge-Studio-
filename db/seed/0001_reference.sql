-- Plans (blueprint: brief section 10). Annual = 10 x monthly (2 months free).
INSERT INTO plans (id, name, price_month_cents, price_year_cents, max_resolution, max_characters, export_minutes_month, watermark, sound_tier, features) VALUES
  ('trial',   'Free Trial', 0,    NULL,  720,  2,    10,  true,  'limited', '{"ai_voices":false,"text_to_sfx":false,"direct_publishing":false,"trial_days":7}'),
  ('starter', 'Starter',    999,  9990,  1080, 10,   30,  false, 'core',    '{"ai_voices":false,"text_to_sfx":false,"direct_publishing":false}'),
  ('creator', 'Creator',    2499, 24990, 2160, NULL, 120, false, 'full',    '{"ai_voices":true,"text_to_sfx":true,"direct_publishing":true}')
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name, price_month_cents = EXCLUDED.price_month_cents, price_year_cents = EXCLUDED.price_year_cents,
  max_resolution = EXCLUDED.max_resolution, max_characters = EXCLUDED.max_characters,
  export_minutes_month = EXCLUDED.export_minutes_month, watermark = EXCLUDED.watermark,
  sound_tier = EXCLUDED.sound_tier, features = EXCLUDED.features;

INSERT INTO licenses (id, summary, commercial) VALUES
  ('user_owned',            'Created by the creator; the creator owns it outright.', true),
  ('tf_library_commercial', 'ToonForge library item, licensed for commercial use in videos made on a paid plan.', true),
  ('tf_library_personal',   'ToonForge library item, licensed for non-commercial use during the free trial.', false)
ON CONFLICT (id) DO NOTHING;
