# ToonForge Studio

Make original, prime-time-sitcom-style cartoons from your own voice: design a character, record your lines, and the app animates the performance, then exports for TikTok, Reels, Shorts or YouTube.

The product design (screens, schema, API, wireframes, milestones) lives in the
[MVP design blueprint](https://claude.ai/artifact/Wby4jn3MWCfdn7xrw943iv).

## Status

Phase 1 is built milestone by milestone (M0 to M6, about 24 weeks in the plan).

| Milestone | What | Status |
| --- | --- | --- |
| M0 | Foundations: schema, API, auth, plans and limits, jobs, events, worker, web shell | Done |
| M1 | Character creator: describe, basic draw, auto-rig, Rig Review | Done (live-tested on all 8 body types) |
| M2 | Voice recorder and auto-acting (lip-sync, emotion, gestures) | Done (live-tested with Whisper) |
| M3 | Backgrounds, SFX library, timeline editor | Done |
| M4 | Export to MP4 and Stripe billing | In review (needs Stripe test keys for a live checkout) |
| M5 | Onboarding, accessibility, moderation | Not started |
| M6 | Beta and launch | Not started |

A failed or canceled export refunds its export minutes.

## Layout

```
apps/api        Fastify + TypeScript REST API (/v1), Postgres, S3 presigned uploads, SSE job events, Stripe
apps/web        Next.js web app
apps/renderer   Export renderer (Node): draws every frame with the shared scene code, mixes audio, encodes MP4
packages/shared Types shared by web and API (plans, jobs, problem codes, timeline ops)
workers         Python workers; Postgres is the job queue (FOR UPDATE SKIP LOCKED)
db/migrations   SQL schema, applied in order
db/seed         Idempotent reference data (plans, licences)
```

## Run it locally

Needs Node 22, pnpm 10, Python 3.11+, Docker and FFmpeg (with librubberband, as in the Debian and Ubuntu packages).

```bash
cp .env.example .env            # then export the variables, or use direnv
docker compose up -d            # Postgres 16 + pgvector, MinIO (S3)
pnpm install
pnpm --filter @toonforge/shared build
pnpm db:migrate
pnpm --filter @toonforge/api dev      # http://localhost:4000
pnpm --filter @toonforge/web dev      # http://localhost:3000
pip install -e './workers[dev]' && toonforge-worker
pnpm --filter @toonforge/renderer dev # takes render jobs; needs ffmpeg on PATH
```

Create the MinIO bucket `toonforge-assets` once at http://localhost:9001 (user `toonforge`, password `toonforge-secret`), and allow GET and PUT from `http://localhost:3000` in its CORS settings (the browser uploads drawings and reads rig manifests directly).

Without an OpenAI key, run the worker with `IMAGE_PROVIDER=sketch` (simple drawn placeholder characters, sheets and
rooms, so auto-rig, lip-sync and the editor preview all work) or `IMAGE_PROVIDER=fake` (flat colour cards, used by tests).

No S3 either? Run the API with `STORAGE=local LOCAL_STORAGE_DIR=./.storage` and the worker and renderer with the same
`LOCAL_STORAGE_DIR`: the API then serves files itself behind signed URLs (development only).

Seed the sound library (and, with an image provider, the preset backgrounds) once:

```bash
toonforge-seed-library               # 45 sounds, synthesised in code
toonforge-seed-library --backgrounds # plus 16 preset rooms in 16:9 and 9:16
```
Speech timing then comes from `TRANSCRIBER=script`, which spreads the script line across the voiced part of the
take; with a key, `TRANSCRIBER=openai` uses Whisper word timestamps.

## Scenes, sound and the editor (M3)

**Open editor** shows the scene preview, the library (sounds, backgrounds, cast) and the timeline. The sound
library is ToonForge's own: every effect, ambience and music loop is synthesised in code (`workers/toonforge_workers/sfxsynth.py`),
so there are no third-party recordings to license. Trial gets the `limited` set, Starter `core`, Creator `full`; the API
refuses clips that use sounds or preset backgrounds above the plan. **Auto sound effects** suggests effects from what
characters say and do (a knock, a reveal, a punchline rimshot), an ambience bed for the setting and a scene-change sting;
**Auto camera** opens wide, then cuts to whoever is talking, with close-ups on big emotions. Text-to-background runs the
lookalike judge with a background prompt so recreations of a famous show's set are blocked. The preview draws frames
with the shared scene evaluator (`packages/shared/src/scene.ts`) and frame drawer (`draw.ts`), which the export renderer reuses.

## Export and billing (M4)

**Export** (from the editor or the studio) renders the project at 720p, 1080p or 4K, as far as the plan allows, in the
project's shape: 9:16 for Shorts, TikTok and Reels, 16:9 for YouTube. The renderer (`apps/renderer`) claims `render`
jobs, draws every frame with the same scene code as the editor preview (so the export matches what you saw), mixes
dialogue, effects, ambience and music with FFmpeg (ambience and music duck under speech), and encodes H.264/AAC MP4
with fast start. Free Trial videos carry a small "Made with ToonForge" watermark. Export minutes are charged when the
export starts and refunded if it fails or is canceled; yearly plans count minutes in monthly windows.

Billing runs on Stripe Checkout and the Stripe customer portal (plan changes with proration, card updates, cancel at
period end). Stripe's webhook drives the plan: events are applied once, in a transaction, and an older event arriving
late never undoes a newer one. To set Stripe up (test mode first):

```bash
STRIPE_SECRET_KEY=sk_test_... WEB_ORIGIN=https://app.example.com \
  pnpm --filter @toonforge/api stripe:setup -- --webhook-url https://api.example.com/v1/webhooks/stripe
```

It creates the Starter and Creator products with monthly and yearly prices, configures the portal, creates the
webhook endpoint, prints the `STRIPE_PRICE_*` values and writes the webhook signing secret to a git-ignored file.
For local testing, `stripe listen --forward-to localhost:4000/v1/webhooks/stripe` gives a signing secret too.

## Voice and auto-acting (M2)

Record or upload a take per script line on **Record voices**. The worker cleans it up (high/low pass, FFT noise
reduction, the chosen voice preset, EBU R128 loudness), gets word timings, and builds a
`toonforge.performance/1` timeline for the character's rig: mouth shapes from the words' phonemes (CMU
pronouncing dictionary, 12 mouth shapes), a face expression from the line's direction or the voice's energy,
pitch range and pace, gestures on emphasis peaks, head moves that follow pitch, blinks and breathing. Acting
intensity runs from subtle to extreme. **Add reactions** lays a scene's lines out on its dialogue track and gives
the other characters looks, nods, laughs, flinches and eye-rolls. Voice presets change the creator's own voice;
there is no voice cloning, and directions asking for an impression of a real person are blocked.

## Tests

```bash
createdb toonforge_test   # or let CI's Postgres service create it
pnpm --filter @toonforge/api test     # API integration tests against a real database
pnpm --filter @toonforge/renderer test # renderer tests (needs ffmpeg; uses the same test database)
pytest -q workers/tests               # worker tests (run after the API tests have built the schema)
```

## Safety rules built in

- Originality gate: prompts naming existing characters, shows or brands are blocked before generation and logged; the
  matched name is never shown to the user. Output similarity checks run in the workers (M1).
- No imitation of real people's voices. Voice cloning (Phase 2) is limited to the creator's own voice with a consent check.
- Every asset records its origin and licence, so exports can state what the creator owns and what is licensed.

## Ownership

Creators own 100% of the characters and content they make.
