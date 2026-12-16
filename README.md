# ToonForge Studio

Make original, prime-time-sitcom-style cartoons from your own voice: design a character, record your lines, and the app animates the performance, then exports for TikTok, Reels, Shorts or YouTube.

The product design (screens, schema, API, wireframes, milestones) lives in the
[MVP design blueprint](https://claude.ai/artifact/Wby4jn3MWCfdn7xrw943iv).

## Status

Phase 1 is built milestone by milestone (M0 to M6, about 24 weeks in the plan).

| Milestone | What | Status |
| --- | --- | --- |
| M0 | Foundations: schema, API, auth, plans and limits, jobs, events, worker, web shell | Done |
| M1 | Character creator: describe, basic draw, auto-rig, Rig Review | In review (OpenAI provider; needs a live key test) |
| M2 | Voice recorder and auto-acting (lip-sync, emotion, gestures) | Not started |
| M3 | Backgrounds, SFX library, timeline editor | Not started |
| M4 | Rendering and Stripe billing | Billing API scaffolded; renderer not started |
| M5 | Onboarding, accessibility, moderation | Not started |
| M6 | Beta and launch | Not started |

Job types whose pipeline is not built yet (generation, rigging, acting, rendering) fail with a clear
"not available yet" error instead of returning placeholder results. A failed render refunds its export minutes.

## Layout

```
apps/api        Fastify + TypeScript REST API (/v1), Postgres, S3 presigned uploads, SSE job events, Stripe
apps/web        Next.js web app
packages/shared Types shared by web and API (plans, jobs, problem codes, timeline ops)
workers         Python workers; Postgres is the job queue (FOR UPDATE SKIP LOCKED)
db/migrations   SQL schema, applied in order
db/seed         Idempotent reference data (plans, licences)
```

## Run it locally

Needs Node 22, pnpm 10, Python 3.11+ and Docker.

```bash
cp .env.example .env            # then export the variables, or use direnv
docker compose up -d            # Postgres 16 + pgvector, MinIO (S3)
pnpm install
pnpm --filter @toonforge/shared build
pnpm db:migrate
pnpm --filter @toonforge/api dev      # http://localhost:4000
pnpm --filter @toonforge/web dev      # http://localhost:3000
pip install -e './workers[dev]' && toonforge-worker
```

Create the MinIO bucket `toonforge-assets` once at http://localhost:9001 (user `toonforge`, password `toonforge-secret`), and allow GET and PUT from `http://localhost:3000` in its CORS settings (the browser uploads drawings and reads rig manifests directly).

Without an OpenAI key, run the worker with `IMAGE_PROVIDER=fake`: it returns plain coloured test images.

## Tests

```bash
createdb toonforge_test   # or let CI's Postgres service create it
pnpm --filter @toonforge/api test     # API integration tests against a real database
pytest -q workers/tests               # worker tests (run after the API tests have built the schema)
```

## Safety rules built in

- Originality gate: prompts naming existing characters, shows or brands are blocked before generation and logged; the
  matched name is never shown to the user. Output similarity checks run in the workers (M1).
- No imitation of real people's voices. Voice cloning (Phase 2) is limited to the creator's own voice with a consent check.
- Every asset records its origin and licence, so exports can state what the creator owns and what is licensed.

## Ownership

Creators own 100% of the characters and content they make.
