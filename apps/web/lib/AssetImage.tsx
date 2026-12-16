'use client';
import { useEffect, useState } from 'react';
import { api } from './api';

/** Renders an asset through a short-lived signed URL. */
export function AssetImage({ id, alt, style }: { id: string; alt: string; style?: React.CSSProperties }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<{ url: string }>(`/assets/${id}/url`).then((r) => live && setUrl(r.url)).catch(() => live && setUrl(null));
    return () => { live = false; };
  }, [id]);
  if (!url) return <div aria-label={alt} role="img" style={{ background: 'var(--line)', ...style }} />;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt={alt} style={{ objectFit: 'contain', background: '#eee', ...style }} />;
}
