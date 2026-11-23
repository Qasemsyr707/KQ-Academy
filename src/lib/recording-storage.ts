import { createHash, createHmac } from 'node:crypto';

/**
 * Private S3-compatible storage for raw class recordings (Cloudflare R2, AWS S3, MinIO, …).
 * LiveKit Egress uploads here; the processing job reads from here; nobody else does. Objects are never
 * public and their URLs are never sent to a browser. Requests are signed with AWS Signature V4, written
 * here so no SDK is added for four calls.
 *
 * RECORDING_S3_ENDPOINT   https://<account>.r2.cloudflarestorage.com (http only on loopback, for tests)
 * RECORDING_S3_REGION     "auto" for R2
 * RECORDING_S3_BUCKET     a private bucket used only for recordings
 * RECORDING_S3_ACCESS_KEY / RECORDING_S3_SECRET_KEY   scoped to that bucket
 */

export class RecordingStorageError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

export type StorageConfig = { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string };

export function storageConfig(env = process.env): StorageConfig | null {
  const endpoint = env.RECORDING_S3_ENDPOINT?.trim();
  const region = env.RECORDING_S3_REGION?.trim() || 'auto';
  const bucket = env.RECORDING_S3_BUCKET?.trim();
  const accessKey = env.RECORDING_S3_ACCESS_KEY?.trim();
  const secretKey = env.RECORDING_S3_SECRET_KEY?.trim();
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) || url.username || url.password || url.search) return null;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return null;
  return { endpoint: url.origin, region, bucket, accessKey, secretKey };
}

export const RECORDING_SETUP_MESSAGE = 'التسجيل غير مُفعّل: لم يُضبط التخزين الخاص للتسجيلات (RECORDING_S3_*) أو LiveKit على الخادم.';

const KEY = /^recordings\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/part-\d{1,3}\.mp4$/;
/** Unique, unguessable-enough and validated: recordings/<class>/<recording>/part-<n>.mp4 */
export function recordingObjectKey(liveClassId: string, recordingId: string, part: number) {
  const key = `recordings/${liveClassId}/${recordingId}/part-${part}.mp4`;
  if (!KEY.test(key)) throw new RecordingStorageError(400, 'bad_key', 'مفتاح التسجيل غير صالح');
  return key;
}
export const isRecordingKey = (key: string) => KEY.test(key);

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const encodeKey = (key: string) => key.split('/').map(part => encodeURIComponent(part)).join('/');

/** Signs one request (path-style URL). Exported for tests. */
export function signRequest(config: StorageConfig, method: string, key: string, now = new Date(), payloadHash = 'UNSIGNED-PAYLOAD') {
  const url = new URL(`${config.endpoint}/${config.bucket}/${encodeKey(key)}`);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const signed = Object.keys(headers).sort();
  const canonical = [method, url.pathname, '', ...signed.map(h => `${h}:${headers[h]}`), '', signed.join(';'), payloadHash].join('\n');
  const scope = `${day}/${config.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${config.secretKey}`, day), config.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  return {
    url: url.toString(),
    headers: { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` },
  };
}

function need(config: StorageConfig | null) {
  if (!config) throw new RecordingStorageError(503, 'not_configured', RECORDING_SETUP_MESSAGE);
  return config;
}

async function call(config: StorageConfig, method: 'HEAD' | 'GET' | 'DELETE', key: string, timeoutMs = 20_000) {
  if (!isRecordingKey(key)) throw new RecordingStorageError(400, 'bad_key', 'مفتاح التسجيل غير صالح');
  const { url, headers } = signRequest(config, method, key);
  try {
    return await fetch(url, { method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new RecordingStorageError(502, 'storage_unreachable', 'تعذّر الوصول إلى تخزين التسجيلات');
  }
}

/** Size of a stored recording, or null when it does not exist (yet). */
export async function headRecording(key: string, config = storageConfig()) {
  const r = await call(need(config), 'HEAD', key);
  if (r.status === 404) return null;
  if (!r.ok) throw new RecordingStorageError(502, 'storage_error', `تخزين التسجيلات أعاد ${r.status}`);
  const size = Number(r.headers.get('content-length'));
  return { size: Number.isFinite(size) ? size : 0, type: r.headers.get('content-type') ?? '' };
}

/** A streaming body of the recording: it is piped onward, never loaded into memory. */
export async function openRecording(key: string, config = storageConfig()) {
  const r = await call(need(config), 'GET', key, 60 * 60_000);
  if (!r.ok || !r.body) throw new RecordingStorageError(r.status === 404 ? 404 : 502, r.status === 404 ? 'storage_missing' : 'storage_error', 'تعذّر قراءة ملف التسجيل');
  return { body: r.body, size: Number(r.headers.get('content-length')) || 0 };
}

export async function deleteRecordingSource(key: string, config = storageConfig()) {
  const r = await call(need(config), 'DELETE', key);
  if (!r.ok && r.status !== 404) throw new RecordingStorageError(502, 'storage_error', 'تعذّر حذف الملف المصدر');
}

/** Upload target given to LiveKit Egress (the credentials go to LiveKit only, never to a browser). */
export function egressUploadTarget(config = storageConfig()) {
  const c = need(config);
  return { accessKey: c.accessKey, secret: c.secretKey, region: c.region, endpoint: c.endpoint, bucket: c.bucket, forcePathStyle: true };
}
