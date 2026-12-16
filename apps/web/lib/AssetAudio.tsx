'use client';
import { useEffect, useState } from 'react';
import { api } from './api';

/** An <audio> player for an asset, through a short-lived signed URL. */
export function AssetAudio({ id, label }: { id: string; label: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<{ url: string }>(`/assets/${id}/url`).then((r) => live && setUrl(r.url)).catch(() => live && setUrl(null));
    return () => { live = false; };
  }, [id]);
  if (!url) return <span className="muted">Loading audio…</span>;
  return <audio controls preload="none" src={url} aria-label={label} style={{ height: 32, maxWidth: 240 }} />;
}
