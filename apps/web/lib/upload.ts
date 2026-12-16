import { api } from './api';

/** Uploads a blob through a presigned PUT and marks it complete. Returns the asset id. */
export async function uploadBlob(blob: Blob, mime: string, origin: 'user_upload' | 'user_drawn' = 'user_upload'): Promise<string> {
  const { upload } = await api<{ upload: { id: string; put_url: string; headers: Record<string, string> } }>('/uploads', {
    method: 'POST',
    json: { mime, bytes: blob.size, origin },
  });
  const put = await fetch(upload.put_url, { method: 'PUT', body: blob, headers: upload.headers });
  if (!put.ok) throw new Error('upload failed');
  await api(`/uploads/${upload.id}/complete`, { method: 'POST' });
  return upload.id;
}
