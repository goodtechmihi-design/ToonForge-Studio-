import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface Storage {
  get(key: string): Promise<Buffer>;
  put(key: string, data: Buffer, mime: string): Promise<void>;
}

export function localStorage(root: string): Storage {
  const full = (key: string) => {
    const p = path.resolve(root, key);
    if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error('storage key escapes the root');
    return p;
  };
  return {
    get: (key) => readFile(full(key)),
    put: async (key, data) => {
      await mkdir(path.dirname(full(key)), { recursive: true });
      await writeFile(full(key), data);
    },
  };
}

export function s3Storage(): Storage {
  const bucket = process.env.S3_BUCKET ?? 'toonforge-assets';
  const client = new S3Client({
    region: process.env.S3_REGION ?? 'us-east-1',
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: Boolean(process.env.S3_ENDPOINT),
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? 'toonforge', secretAccessKey: process.env.S3_SECRET_KEY ?? 'toonforge-secret' },
  });
  return {
    get: async (key) => {
      const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await r.Body!.transformToByteArray());
    },
    put: async (key, data, mime) => {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: data, ContentType: mime }));
    },
  };
}

export const storageFromEnv = (): Storage => (process.env.LOCAL_STORAGE_DIR ? localStorage(process.env.LOCAL_STORAGE_DIR) : s3Storage());
