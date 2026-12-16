'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { bodyType, rigParts, type RigPart } from '@toonforge/shared';
import { api, ApiError } from '@/lib/api';
import { CANVAS_SIZE, History, floodFill, hexToRgba, mirrorX, strokeWidth } from '@/lib/drawing';

type Tool = 'brush' | 'pen' | 'eraser' | 'fill' | 'rect' | 'ellipse';
const TOOLS: { id: Tool; label: string; key: string }[] = [
  { id: 'brush', label: 'Brush', key: 'B' },
  { id: 'pen', label: 'Pen', key: 'P' },
  { id: 'eraser', label: 'Eraser', key: 'E' },
  { id: 'fill', label: 'Fill', key: 'G' },
  { id: 'rect', label: 'Rectangle', key: 'R' },
  { id: 'ellipse', label: 'Ellipse', key: 'O' },
];
const PALETTE = ['#1d1b16', '#ffffff', '#f5c99b', '#c68642', '#8d5524', '#ff6b2c', '#e63946', '#2a9d8f', '#3a86ff', '#ffbe0b', '#6a4c93', '#7cb518'];

export default function DrawStudio() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const view = useRef<HTMLCanvasElement>(null);
  const layers = useRef<Record<string, HTMLCanvasElement>>({});
  const history = useRef(new History<{ part: string; image: ImageData }>());
  const drag = useRef<{ x: number; y: number; snapshot: ImageData } | null>(null);
  const [RIG_PARTS, setParts] = useState<RigPart[]>(() => rigParts(bodyType('man')));
  const [part, setPart] = useState('head');
  useEffect(() => {
    api<{ character: { body_type: string } }>(`/characters/${id}`).then((r) => setParts(rigParts(bodyType(r.character.body_type)))).catch(() => {});
  }, [id]);
  const [tool, setTool] = useState<Tool>('brush');
  const [color, setColor] = useState('#1d1b16');
  const [size, setSize] = useState(8);
  const [symmetry, setSymmetry] = useState(false);
  const [drawn, setDrawn] = useState<Record<string, boolean>>({});
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [, force] = useState(0);
  const [status, setStatus] = useState<string | null>(null);

  const layer = (pid: string) => {
    if (!layers.current[pid]) {
      const c = document.createElement('canvas');
      c.width = c.height = CANVAS_SIZE;
      layers.current[pid] = c;
    }
    return layers.current[pid]!;
  };

  const render = useCallback(() => {
    const ctx = view.current?.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#fafafa';
    ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    for (const p of RIG_PARTS) {
      ctx.save();
      ctx.setLineDash([8, 8]);
      ctx.strokeStyle = p.id === part ? 'rgba(255,107,44,0.9)' : 'rgba(0,0,0,0.12)';
      ctx.lineWidth = p.id === part ? 3 : 2;
      ctx.strokeRect(...p.guide);
      ctx.restore();
    }
    if (symmetry) {
      ctx.save();
      ctx.strokeStyle = 'rgba(58,134,255,0.5)';
      ctx.beginPath();
      ctx.moveTo(CANVAS_SIZE / 2, 0);
      ctx.lineTo(CANVAS_SIZE / 2, CANVAS_SIZE);
      ctx.stroke();
      ctx.restore();
    }
    for (const p of [...RIG_PARTS].sort((a, b) => a.z - b.z)) {
      if (!hidden[p.id] && layers.current[p.id]) ctx.drawImage(layers.current[p.id]!, 0, 0);
    }
  }, [part, symmetry, hidden, RIG_PARTS]);

  useEffect(render, [render]);

  const point = (e: React.PointerEvent) => {
    const r = view.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * CANVAS_SIZE, y: ((e.clientY - r.top) / r.height) * CANVAS_SIZE };
  };

  const ctxFor = () => {
    const ctx = layer(part).getContext('2d', { willReadFrequently: true })!;
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineCap = ctx.lineJoin = 'round';
    return ctx;
  };

  const snapshot = () => layer(part).getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, CANVAS_SIZE, CANVAS_SIZE);

  function shape(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
    ctx.lineWidth = size;
    ctx.beginPath();
    if (tool === 'rect') ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    else ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  function onDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    const { x, y } = point(e);
    const before = snapshot();
    history.current.push({ part, image: before });
    const ctx = ctxFor();
    if (tool === 'fill') {
      const img = snapshot();
      floodFill(img.data, CANVAS_SIZE, CANVAS_SIZE, x, y, hexToRgba(color));
      ctx.putImageData(img, 0, 0);
      setDrawn((d) => ({ ...d, [part]: true }));
      render();
      force((n) => n + 1);
      return;
    }
    drag.current = { x, y, snapshot: before };
  }

  function onMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drag.current) return;
    const { x, y } = point(e);
    const ctx = ctxFor();
    const { x: x0, y: y0 } = drag.current;
    if (tool === 'rect' || tool === 'ellipse') {
      ctx.putImageData(drag.current.snapshot, 0, 0);
      shape(ctx, x0, y0, x, y);
      if (symmetry) shape(ctx, mirrorX(x0), y0, mirrorX(x), y);
    } else {
      ctx.lineWidth = tool === 'pen' ? Math.max(2, size / 2) : strokeWidth(size, e.pressure, e.pointerType);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x, y);
      if (symmetry) {
        ctx.moveTo(mirrorX(x0), y0);
        ctx.lineTo(mirrorX(x), y);
      }
      ctx.stroke();
      drag.current = { ...drag.current, x, y };
    }
    render();
  }

  function onUp() {
    if (drag.current) setDrawn((d) => ({ ...d, [part]: true }));
    drag.current = null;
    force((n) => n + 1);
  }

  const undo = useCallback(() => {
    const top = history.current.undo({ part, image: snapshot() });
    if (top) { layer(top.part).getContext('2d')!.putImageData(top.image, 0, 0); setPart(top.part); render(); force((n) => n + 1); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [part, render]);
  const redo = useCallback(() => {
    const next = history.current.redo({ part, image: snapshot() });
    if (next) { layer(next.part).getContext('2d')!.putImageData(next.image, 0, 0); setPart(next.part); render(); force((n) => n + 1); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [part, render]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT') return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      const t = TOOLS.find((t) => t.key.toLowerCase() === e.key.toLowerCase());
      if (t) setTool(t.id);
      if (e.key === '[') setSize((s) => Math.max(1, s - 2));
      if (e.key === ']') setSize((s) => Math.min(80, s + 2));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo]);

  const missing = RIG_PARTS.filter((p) => p.required && !drawn[p.id]);

  async function buildCharacter() {
    setStatus('Uploading your drawing…');
    try {
      const flat = document.createElement('canvas');
      flat.width = flat.height = CANVAS_SIZE;
      const ctx = flat.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
      for (const p of [...RIG_PARTS].sort((a, b) => a.z - b.z)) if (layers.current[p.id]) ctx.drawImage(layers.current[p.id]!, 0, 0);
      const blob = await new Promise<Blob>((res, rej) => flat.toBlob((b) => (b ? res(b) : rej(new Error('export failed'))), 'image/png'));
      const { upload } = await api<{ upload: { id: string; put_url: string; headers: Record<string, string> } }>('/uploads', {
        method: 'POST', json: { mime: 'image/png', bytes: blob.size, origin: 'user_drawn' },
      });
      const put = await fetch(upload.put_url, { method: 'PUT', body: blob, headers: upload.headers });
      if (!put.ok) throw new Error('upload failed');
      await api(`/uploads/${upload.id}/complete`, { method: 'POST' });
      setStatus('Cleaning up your drawing into 4 options…');
      await api(`/characters/${id}/designs`, { method: 'POST', json: { mode: 'draw', sketch_asset_id: upload.id } });
      router.push(`/cast/${id}`);
    } catch (err) {
      setStatus(err instanceof ApiError ? err.message : 'Could not upload the drawing. Try again.');
    }
  }

  return (
    <main className="wrap" style={{ maxWidth: 1320 }}>
      <p><Link href={`/cast/${id}`}>← Character</Link></p>
      <div style={{ display: 'grid', gridTemplateColumns: '64px 1fr 260px', gap: 16, alignItems: 'start' }}>
        <div role="toolbar" aria-label="Drawing tools" aria-orientation="vertical" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {TOOLS.map((t) => (
            <button key={t.id} type="button" className={`btn ${tool === t.id ? '' : 'secondary'}`} style={{ padding: '6px 4px', fontSize: 11 }}
              aria-pressed={tool === t.id} title={`${t.label} (${t.key})`} onClick={() => setTool(t.id)}>{t.label}</button>
          ))}
          <button type="button" className={`btn ${symmetry ? '' : 'secondary'}`} style={{ padding: '6px 4px', fontSize: 11 }} aria-pressed={symmetry} onClick={() => setSymmetry((s) => !s)}>Mirror</button>
          <button type="button" className="btn secondary" style={{ padding: '6px 4px', fontSize: 11 }} onClick={undo} disabled={!history.current.canUndo} title="Undo (Ctrl+Z)">Undo</button>
          <button type="button" className="btn secondary" style={{ padding: '6px 4px', fontSize: 11 }} onClick={redo} disabled={!history.current.canRedo} title="Redo (Ctrl+Shift+Z)">Redo</button>
        </div>
        <canvas ref={view} width={CANVAS_SIZE} height={CANVAS_SIZE} aria-label={`Drawing canvas, drawing the ${RIG_PARTS.find((p) => p.id === part)!.label}`}
          style={{ width: '100%', maxWidth: 760, aspectRatio: '1', border: '2px solid var(--line)', borderRadius: 12, touchAction: 'none', cursor: 'crosshair', background: '#fafafa' }}
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} />
        <aside className="card">
          <h2 style={{ fontSize: 16, marginTop: 0 }}>Parts</h2>
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {[...RIG_PARTS].sort((a, b) => b.z - a.z).map((p) => (
              <li key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0' }}>
                <input type="checkbox" aria-label={`Show ${p.label}`} checked={!hidden[p.id]} style={{ width: 'auto' }}
                  onChange={() => setHidden((h) => ({ ...h, [p.id]: !h[p.id] }))} />
                <button type="button" onClick={() => setPart(p.id)} aria-current={part === p.id}
                  style={{ all: 'unset', cursor: 'pointer', flex: 1, fontWeight: part === p.id ? 700 : 400 }}>
                  {p.label}{p.required ? '' : ' (optional)'}
                </button>
                <span aria-label={drawn[p.id] ? 'drawn' : 'not drawn'}>{drawn[p.id] ? '✓' : ''}</span>
              </li>
            ))}
          </ul>
          <label htmlFor="size">Size {size}</label>
          <input id="size" type="range" min={1} max={80} value={size} onChange={(e) => setSize(Number(e.target.value))} />
          <label>Colour</label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 4 }}>
            {PALETTE.map((c) => (
              <button key={c} type="button" aria-label={`Colour ${c}`} aria-pressed={color === c} onClick={() => setColor(c)}
                style={{ aspectRatio: '1', borderRadius: 6, background: c, border: color === c ? '3px solid var(--accent)' : '1px solid var(--line)' }} />
            ))}
          </div>
          <input type="color" aria-label="Custom colour" value={color} onChange={(e) => setColor(e.target.value)} style={{ marginTop: 6, height: 36 }} />
          <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '16px 0' }} />
          {missing.length > 0 && <p className="muted" style={{ fontSize: 13 }}>Still to draw: {missing.map((p) => p.label).join(', ')}. The AI fills in anything you leave out.</p>}
          <button type="button" className="btn" onClick={buildCharacter} disabled={!Object.values(drawn).some(Boolean)}>Turn into 4 clean options</button>
          {status && <p role="status" style={{ fontSize: 14 }}>{status}</p>}
        </aside>
      </div>
    </main>
  );
}
