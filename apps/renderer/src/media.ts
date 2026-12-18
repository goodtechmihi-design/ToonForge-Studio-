import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import {
  DEFAULT_ANCHORS, bodyType, knockOutBackground,
  type DrawableImage, type PerformanceDoc, type RigForScene, type SceneLike, type SpriteMeta,
} from '@toonforge/shared';
import type pg from 'pg';
import type { Storage } from './storage.js';

export interface SnapshotScene extends SceneLike { background_id: string | null }
export interface SnapshotDoc {
  fps?: number;
  scenes: SnapshotScene[];
  cast: { character_id: string; rig_id: string }[];
}

interface RigManifest { views: Record<string, string>; expressions: Record<string, string>; visemes: Record<string, string> }

export interface ExportMedia {
  rigs: Record<string, RigForScene>;
  performances: Record<string, PerformanceDoc>;
  /** performance id -> cleaned recording asset */
  performanceAudio: Record<string, string>;
  backgrounds: Record<string, { sprite: SpriteMeta; floor_y: number }>;
  /** sound item id -> audio asset */
  sounds: Record<string, string>;
  images: Map<string, DrawableImage>;
  /** asset id -> storage key, for every asset the export reads */
  keys: Record<string, string>;
}

/** Everything one export needs, read from the database and storage up front. */
export async function loadMedia(db: pg.Pool, storage: Storage, workspaceId: string, doc: SnapshotDoc): Promise<ExportMedia> {
  const clips = doc.scenes.flatMap((s) => s.tracks.flatMap((t) => t.clips));
  const perfIds = [...new Set(clips.filter((c) => c.kind === 'performance' && c.ref_id).map((c) => c.ref_id!))];
  const soundIds = [...new Set(clips.filter((c) => ['sfx', 'bed', 'music'].includes(c.kind) && c.ref_id).map((c) => c.ref_id!))];
  const bgIds = [...new Set(doc.scenes.map((s) => s.background_id).filter((x): x is string => Boolean(x)))];
  const rigIds = doc.cast.map((c) => c.rig_id);

  // Workspace checks: rigs and performances must belong to this workspace; backgrounds and sounds may be library items.
  const [rigs, perfs, bgs, sounds] = await Promise.all([
    db.query<{ id: string; character_id: string; rig_asset_id: string; anchors: Partial<RigForScene['anchors']> | null; body_type: string }>(
      `SELECT r.id, r.character_id, r.rig_asset_id, r.anchors, c.body_type FROM character_rigs r JOIN characters c ON c.id = r.character_id
        WHERE r.id = ANY($1) AND c.workspace_id = $2`, [rigIds, workspaceId]),
    db.query<{ id: string; track_data_asset_id: string; clean_asset_id: string }>(
      `SELECT p.id, p.track_data_asset_id, r.clean_asset_id FROM performances p JOIN recordings r ON r.id = p.recording_id
         JOIN lines l ON l.id = r.line_id JOIN projects pr ON pr.id = l.project_id
        WHERE p.id = ANY($1) AND p.status = 'ready' AND pr.workspace_id = $2`, [perfIds, workspaceId]),
    db.query<{ id: string; image_asset_id: string; floor_line: { y: number } | null }>(
      `SELECT id, image_asset_id, floor_line FROM backgrounds WHERE id = ANY($1) AND status = 'ready' AND (workspace_id IS NULL OR workspace_id = $2)`,
      [bgIds, workspaceId]),
    db.query<{ id: string; asset_id: string }>('SELECT id, asset_id FROM sound_items WHERE id = ANY($1)', [soundIds]),
  ]);

  const keyCache: Record<string, string> = {};
  const resolveKeys = async (ids: string[]) => {
    const want = ids.filter((id) => id && !keyCache[id]);
    if (!want.length) return;
    const { rows } = await db.query<{ id: string; storage_key: string }>('SELECT id, storage_key FROM assets WHERE id = ANY($1)', [want]);
    for (const r of rows) keyCache[r.id] = r.storage_key;
  };
  const read = async (assetId: string) => {
    await resolveKeys([assetId]);
    const key = keyCache[assetId];
    if (!key) throw new Error(`asset ${assetId} has no stored file`);
    return storage.get(key);
  };

  const images = new Map<string, DrawableImage>();
  const loadSprite = async (assetId: string, knockout: boolean): Promise<SpriteMeta> => {
    const img: Image = await loadImage(await read(assetId));
    if (!knockout) {
      images.set(assetId, { bitmap: img, pixels: null });
      return { asset_id: assetId, w: img.width, h: img.height, bbox: { x: 0, y: 0, w: 1, h: 1 } };
    }
    const c = createCanvas(img.width, img.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height);
    const bbox = knockOutBackground(data.data, img.width, img.height);
    ctx.putImageData(data, 0, 0);
    images.set(assetId, { bitmap: c, pixels: { width: img.width, height: img.height, data: data.data } });
    return { asset_id: assetId, w: img.width, h: img.height, bbox };
  };

  const out: ExportMedia = { rigs: {}, performances: {}, performanceAudio: {}, backgrounds: {}, sounds: {}, images, keys: keyCache };

  for (const r of rigs.rows) {
    const man = JSON.parse((await read(r.rig_asset_id)).toString('utf8')) as RigManifest;
    const bt = bodyType(r.body_type as never);
    const load = async (ids: Record<string, string>) => {
      const o: Record<string, SpriteMeta> = {};
      await Promise.all(Object.entries(ids ?? {}).map(async ([k, aid]) => { o[k] = await loadSprite(aid, true); }));
      return o;
    };
    const [views, expressions, visemes] = await Promise.all([load(man.views), load(man.expressions), load(man.visemes)]);
    out.rigs[r.character_id] = {
      character_id: r.character_id,
      height_scale: { adult: 1, young_adult: 0.98, teen: 0.9, child: 0.72 }[bt.ageGroup],
      views, expressions, visemes,
      anchors: {
        body_mouth: r.anchors?.body_mouth ?? DEFAULT_ANCHORS.body_mouth(bt.headRatio),
        portrait_mouth: r.anchors?.portrait_mouth ?? DEFAULT_ANCHORS.portrait_mouth,
      },
    };
  }
  for (const p of perfs.rows) {
    out.performances[p.id] = JSON.parse((await read(p.track_data_asset_id)).toString('utf8')) as PerformanceDoc;
    out.performanceAudio[p.id] = p.clean_asset_id;
  }
  for (const b of bgs.rows) {
    out.backgrounds[b.id] = { sprite: await loadSprite(b.image_asset_id, false), floor_y: b.floor_line?.y ?? 0.8 };
  }
  for (const s of sounds.rows) out.sounds[s.id] = s.asset_id;
  await resolveKeys([...Object.values(out.performanceAudio), ...Object.values(out.sounds)]);
  return out;
}
