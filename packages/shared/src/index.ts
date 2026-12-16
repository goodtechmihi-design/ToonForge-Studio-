// Types shared by the web app, the API and (by convention) the Python workers.

export type PlanId = 'trial' | 'starter' | 'creator' | 'studio';
export type Aspect = '9:16' | '16:9';
export type ProjectForm = 'short' | 'long';

export type JobType =
  | 'char_generate'
  | 'char_rig'
  | 'bg_generate'
  | 'audio_clean'
  | 'perform'
  | 'reactions'
  | 'sfx_suggest'
  | 'moderate'
  | 'render';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface JobEvent {
  id: string;
  workspace_id: string;
  type: JobType;
  status: JobStatus;
  progress: number;
}

/** Problem codes the UI must handle (blueprint section 3). */
export type ProblemCode =
  | 'unauthenticated'
  | 'not_found'
  | 'validation_failed'
  | 'plan_limit_reached'
  | 'feature_not_in_plan'
  | 'content_blocked'
  | 'moderation_pending'
  | 'revision_conflict'
  | 'quota_exhausted'
  | 'rate_limited';

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: ProblemCode;
  detail?: string;
  [extra: string]: unknown;
}

export interface Entitlements {
  plan: PlanId;
  status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'expired';
  period_end: string;
  max_resolution: number;
  max_characters: number | null;
  characters_used: number;
  export_seconds_limit: number | null;
  export_seconds_used: number;
  watermark: boolean;
  sound_tier: 'limited' | 'core' | 'full';
  features: Record<string, boolean | number>;
}

export type TrackKind = 'camera' | 'character' | 'dialogue' | 'sfx' | 'bed' | 'music' | 'caption';
export type ClipKind =
  | 'performance' | 'action' | 'placement' | 'keyframes'
  | 'sfx' | 'bed' | 'music' | 'camera' | 'caption';

export interface ClipInput {
  kind: ClipKind;
  start_ms: number;
  duration_ms: number;
  ref_id?: string | null;
  params?: Record<string, unknown>;
}

/** Timeline edit ops (blueprint section 3, "Timeline edit ops"). */
export type TimelineOp =
  | { op: 'clip.add'; track_id: string; clip: ClipInput; client_id?: string }
  | { op: 'clip.move'; clip_id: string; start_ms: number; track_id?: string }
  | { op: 'clip.trim'; clip_id: string; start_ms?: number; duration_ms: number }
  | { op: 'clip.update'; clip_id: string; params: Record<string, unknown> }
  | { op: 'clip.remove'; clip_id: string }
  | { op: 'track.add'; scene_id: string; kind: TrackKind; character_id?: string | null }
  | { op: 'track.update'; track_id: string; muted?: boolean; locked?: boolean; gain_db?: number }
  | { op: 'scene.add'; name: string; background_id?: string | null; duration_ms?: number }
  | { op: 'scene.update'; scene_id: string; name?: string; background_id?: string | null; lighting?: Lighting; duration_ms?: number }
  | { op: 'scene.reorder'; scene_ids: string[] }
  | { op: 'scene.remove'; scene_id: string };

export type Lighting = 'day' | 'night' | 'sunset' | 'rain' | 'flashback';

export const EXPORT_PRESETS = {
  youtube_16x9: { label: 'YouTube (16:9)', aspect: '16:9' as Aspect, heights: [720, 1080, 2160] },
  shorts_tiktok_reels: { label: 'Shorts / TikTok / Reels (9:16)', aspect: '9:16' as Aspect, heights: [720, 1080, 2160] },
} as const;
export type ExportPreset = keyof typeof EXPORT_PRESETS;
export * from './rig.js';
export * from './voice.js';
export * from './scene.js';
export * from './sprites.js';
export * from './draw.js';
