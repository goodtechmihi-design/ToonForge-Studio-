/**
 * Originality gate, layer 1: prompt screen (blueprint, "Safety rules").
 * Runs before any AI generation. Layer 2 (output similarity against
 * protected_references embeddings) runs in the workers after generation.
 *
 * The term list here is a small seed. Production loads the full list from
 * protected_references (label + aliases) and refreshes it every few minutes.
 */
import type { Db, Tx } from '../db.js';
import { ProblemError } from './problem.js';

const SEED_TERMS = [
  // Well-known animated sitcom and cartoon franchises and characters.
  'simpsons', 'homer simpson', 'bart simpson', 'family guy', 'peter griffin', 'stewie',
  'south park', 'cartman', 'futurama', 'bender', 'bob\'s burgers', 'rick and morty',
  'king of the hill', 'hank hill', 'american dad', 'bojack', 'spongebob', 'mickey mouse',
  'bugs bunny', 'pikachu', 'pokemon', 'scooby', 'garfield', 'snoopy', 'shrek', 'minion',
];

const VOICE_CLONE_PATTERNS = [
  /\b(sound|sounds|sounding|voice|voiced)\s+(exactly\s+)?like\s+[A-Z][a-z]+\s+[A-Z][a-z]+/,
  /\bimpersonat(e|ion|ing)\b/i,
  /\bclone\s+(the\s+)?voice\s+of\b/i,
  // Acting directions: "in the voice of Jane Doe", "a Jane Doe impression", "impression of ..."
  /\b(voice|accent)\s+of\s+[A-Z][a-z]+\s+[A-Z][a-z]+/,
  /\bimpression\s+of\b/i,
  /\b[A-Z][a-z]+\s+[A-Z][a-z]+\s+(impression|voice)\b/,
];

const STYLE_IMITATION = /\b(in the style of|looks? like|lookalike|look-alike|ripoff|rip-off|knock-?off)\b/i;

export interface ScreenResult {
  verdict: 'pass' | 'block';
  reason?: 'resembles_existing_character' | 'imitates_real_person';
  matched?: string;
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ');

export function screenPrompt(prompt: string, extraTerms: string[] = []): ScreenResult {
  const text = ` ${normalize(prompt)} `;
  for (const term of [...SEED_TERMS, ...extraTerms]) {
    if (text.includes(` ${normalize(term).trim()} `)) {
      return { verdict: 'block', reason: 'resembles_existing_character', matched: term };
    }
  }
  if (VOICE_CLONE_PATTERNS.some((re) => re.test(prompt))) {
    return { verdict: 'block', reason: 'imitates_real_person' };
  }
  return { verdict: 'pass' };
}

/** Screens a prompt, logs the check, and throws content_blocked on a block. */
export async function enforcePromptScreen(
  q: Db | Tx,
  workspaceId: string,
  prompt: string,
  subject: { type: string; id?: string },
): Promise<void> {
  const { rows } = await q.query<{ label: string; aliases: string[] }>(
    'SELECT label, aliases FROM protected_references WHERE active',
  );
  const extra = rows.flatMap((r) => [r.label, ...r.aliases]);
  const result = screenPrompt(prompt, extra);
  const styleFlag = result.verdict === 'pass' && STYLE_IMITATION.test(prompt);
  await q.query(
    `INSERT INTO moderation_checks (workspace_id, subject_type, subject_id, check_type, verdict, details)
     VALUES ($1, $2, $3, 'prompt_ip', $4, $5)`,
    [workspaceId, subject.type, subject.id ?? null, styleFlag ? 'review' : result.verdict, { matched: result.matched ?? null, reason: result.reason ?? null }],
  );
  if (result.verdict === 'block') {
    const detail =
      result.reason === 'imitates_real_person'
        ? 'ToonForge can not imitate real people. Describe an original voice or character instead.'
        : 'This looks too close to an existing character. Try describing your own original idea.';
    // The matched term is never returned to the client.
    throw new ProblemError(422, 'content_blocked', 'Content blocked', { reason: result.reason, detail });
  }
}
