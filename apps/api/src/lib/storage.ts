import { createHmac, timingSafeEqual } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';

export interface Storage {
  presignPut(key: string, mime: string): Promise<string>;
  presignGet(key: string, expiresSeconds?: number): Promise<string>;
}

export function createS3Storage(): Storage {
  const client = new S3Client({
    region: config.s3.region,
    endpoint: config.s3.endpoint,
    forcePathStyle: Boolean(config.s3.endpoint),
    credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
  });
  return {
    presignPut: (key, mime) =>
      getSignedUrl(client, new PutObjectCommand({ Bucket: config.s3.bucket, Key: key, ContentType: mime }), { expiresIn: 900 }),
    presignGet: (key, expiresSeconds = 3600) =>
      getSignedUrl(client, new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }), { expiresIn: expiresSeconds }),
  };
}

/** In-memory stand-in for tests. */
export function createFakeStorage(): Storage {
  return {
    presignPut: async (key) => `https://storage.test/put/${key}`,
    presignGet: async (key) => `https://storage.test/get/${key}`,
  };
}

/**
 * Local-disk storage for development without S3 (STORAGE=local). The API serves
 * the files itself at /v1/local-files with short-lived HMAC-signed URLs, so the
 * browser flow (presigned PUT, signed GET) is the same as with S3. Refused in production.
 */
export interface LocalStorage extends Storage {
  root: string;
  verify(key: string, method: 'GET' | 'PUT', exp: string, sig: string): boolean;
}

export function createLocalStorage(root: string, publicBase: string, secret: string): LocalStorage {
  const sign = (key: string, method: string, exp: number) => createHmac('sha256', secret).update(`${method}\n${key}\n${exp}`).digest('hex');
  const url = (key: string, method: 'GET' | 'PUT', seconds: number) => {
    const exp = Math.floor(Date.now() / 1000) + seconds;
    return `${publicBase}/v1/local-files/${key.split('/').map(encodeURIComponent).join('/')}?m=${method}&exp=${exp}&sig=${sign(key, method, exp)}`;
  };
  return {
    root,
    presignPut: async (key) => url(key, 'PUT', 900),
    presignGet: async (key, seconds = 3600) => url(key, 'GET', seconds),
    verify: (key, method, exp, sig) => {
      if (!/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
      const want = Buffer.from(sign(key, method, Number(exp)));
      const got = Buffer.from(sig);
      return want.length === got.length && timingSafeEqual(want, got);
    },
  };
}
