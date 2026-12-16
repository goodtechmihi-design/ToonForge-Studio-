'use client';
import { useEffect, useRef, useState } from 'react';
import { DEFAULT_ANCHORS, bodyType, type MouthAnchor } from '@toonforge/shared';
import { api } from './api';
import { MediaCache, type LoadedImage } from './media';

type Which = 'body_mouth' | 'portrait_mouth';

/**
 * Rig Review step: tap where the mouth is on the front view and on a face portrait,
 * so lip-sync mouths land in the right place.
 */
export function MouthSetter({ characterId, rigId, frontAsset, portraitAsset, bodyTypeId }: {
  characterId: string; rigId: string; frontAsset: string; portraitAsset: string; bodyTypeId: string;
}) {
  const [anchors, setAnchors] = useState<Record<Which, MouthAnchor>>({
    body_mouth: DEFAULT_ANCHORS.body_mouth(bodyType(bodyTypeId as never).headRatio),
    portrait_mouth: DEFAULT_ANCHORS.portrait_mouth,
  });
  const [saved, setSaved] = useState(true);
  const [imgs, setImgs] = useState<Partial<Record<Which, LoadedImage>>>({});
  const cache = useRef(new MediaCache());

  useEffect(() => {
    let live = true;
    void api<{ rig: { anchors: Partial<Record<Which, MouthAnchor>> | null } }>(`/characters/${characterId}/rigs/${rigId}`).then((r) => {
      if (live && r.rig.anchors) setAnchors((a) => ({ ...a, ...r.rig.anchors }));
    });
    void Promise.all([cache.current.image(frontAsset, true), cache.current.image(portraitAsset, true)]).then(([f, p]) => live && setImgs({ body_mouth: f, portrait_mouth: p }));
    return () => { live = false; };
  }, [characterId, rigId, frontAsset, portraitAsset]);

  async function save() {
    await api(`/characters/${characterId}/rigs/${rigId}/anchors`, { method: 'PATCH', json: anchors });
    setSaved(true);
  }

  return (
    <div>
      <h2 style={{ fontSize: 16, marginTop: 0 }}>Mouth position for lip-sync</h2>
      <p className="muted" style={{ fontSize: 14 }}>Tap the middle of the mouth in both pictures. Use the slider to match the mouth’s width.</p>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {(['body_mouth', 'portrait_mouth'] as const).map((k) => (
          <AnchorPicker key={k} img={imgs[k]} anchor={anchors[k]} label={k === 'body_mouth' ? 'Full body' : 'Close-up'}
            onChange={(a) => { setAnchors((x) => ({ ...x, [k]: a })); setSaved(false); }} />
        ))}
      </div>
      <button className="btn" style={{ marginTop: 8 }} onClick={save} disabled={saved}>{saved ? 'Saved' : 'Save mouth position'}</button>
    </div>
  );
}

function AnchorPicker({ img, anchor, label, onChange }: { img?: LoadedImage; anchor: MouthAnchor; label: string; onChange: (a: MouthAnchor) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const SIZE = 160;
  useEffect(() => {
    const c = ref.current?.getContext('2d');
    if (!c || !img) return;
    const { w, h, bbox } = img.meta;
    const sw = bbox.w * w, sh = bbox.h * h;
    const k = Math.min(SIZE / sw, SIZE / sh);
    const ox = (SIZE - sw * k) / 2, oy = (SIZE - sh * k) / 2;
    c.clearRect(0, 0, SIZE, SIZE);
    c.drawImage(img.bitmap, bbox.x * w, bbox.y * h, sw, sh, ox, oy, sw * k, sh * k);
    const mx = ox + anchor.x * sw * k, my = oy + anchor.y * sh * k, mw = anchor.w * sh * k;
    c.strokeStyle = '#e0704f';
    c.lineWidth = 2;
    c.beginPath();
    c.ellipse(mx, my, mw / 2, Math.max(3, mw / 5), 0, 0, Math.PI * 2);
    c.stroke();
  }, [img, anchor]);
  const click = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!img) return;
    const r = e.currentTarget.getBoundingClientRect();
    const { w, h, bbox } = img.meta;
    const sw = bbox.w * w, sh = bbox.h * h;
    const k = Math.min(SIZE / sw, SIZE / sh);
    const ox = (SIZE - sw * k) / 2, oy = (SIZE - sh * k) / 2;
    const x = ((e.clientX - r.left) * (SIZE / r.width) - ox) / (sw * k);
    const y = ((e.clientY - r.top) * (SIZE / r.height) - oy) / (sh * k);
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) onChange({ ...anchor, x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 });
  };
  return (
    <figure style={{ margin: 0, textAlign: 'center' }}>
      <canvas ref={ref} width={SIZE} height={SIZE} onClick={click} style={{ background: '#eee', borderRadius: 8, cursor: 'crosshair' }} aria-label={`${label}: click the mouth`} />
      <figcaption style={{ fontSize: 12 }}>{label}</figcaption>
      <input type="range" min={0.02} max={0.4} step={0.005} value={anchor.w} aria-label={`${label} mouth width`} onChange={(e) => onChange({ ...anchor, w: Number(e.target.value) })} style={{ width: SIZE }} />
    </figure>
  );
}
