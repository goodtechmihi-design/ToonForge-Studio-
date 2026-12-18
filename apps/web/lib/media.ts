'use client';
import type { SpriteMeta } from '@toonforge/shared';
import { api } from './api';
import { knockOutBackground } from '@toonforge/shared';

export interface LoadedImage { bitmap: CanvasImageSource; meta: SpriteMeta; pixels: ImageData | null }

async function signed(assetId: string): Promise<string> {
  return (await api<{ url: string }>(`/assets/${assetId}/url`)).url;
}

/** Loads and caches images, JSON and audio for the editor preview. */
export class MediaCache {
  private images = new Map<string, Promise<LoadedImage>>();
  private json = new Map<string, Promise<unknown>>();
  private audio = new Map<string, Promise<AudioBuffer>>();

  image(assetId: string, knockout: boolean): Promise<LoadedImage> {
    const key = `${assetId}:${knockout}`;
    let p = this.images.get(key);
    if (!p) {
      p = (async () => {
        const blob = await (await fetch(await signed(assetId))).blob();
        const bmp = await createImageBitmap(blob);
        if (!knockout) {
          return { bitmap: bmp, meta: { asset_id: assetId, w: bmp.width, h: bmp.height, bbox: { x: 0, y: 0, w: 1, h: 1 } }, pixels: null };
        }
        const c = document.createElement('canvas');
        c.width = bmp.width;
        c.height = bmp.height;
        const ctx = c.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(bmp, 0, 0);
        const data = ctx.getImageData(0, 0, c.width, c.height);
        const bbox = knockOutBackground(data.data, c.width, c.height);
        ctx.putImageData(data, 0, 0);
        return { bitmap: c, meta: { asset_id: assetId, w: c.width, h: c.height, bbox }, pixels: data };
      })();
      this.images.set(key, p);
      p.catch(() => this.images.delete(key));
    }
    return p;
  }

  getJson<T>(assetId: string): Promise<T> {
    let p = this.json.get(assetId);
    if (!p) {
      p = signed(assetId).then((u) => fetch(u)).then((r) => r.json());
      this.json.set(assetId, p);
      p.catch(() => this.json.delete(assetId));
    }
    return p as Promise<T>;
  }

  getAudio(assetId: string, ctx: BaseAudioContext): Promise<AudioBuffer> {
    let p = this.audio.get(assetId);
    if (!p) {
      p = signed(assetId).then((u) => fetch(u)).then((r) => r.arrayBuffer()).then((b) => ctx.decodeAudioData(b));
      this.audio.set(assetId, p);
      p.catch(() => this.audio.delete(assetId));
    }
    return p;
  }
}
