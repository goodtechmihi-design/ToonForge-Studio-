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
