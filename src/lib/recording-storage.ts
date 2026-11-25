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
/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* unencoded). */
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodeKey = (key: string) => key.split('/').map(part => rfc3986(part)).join('/');

/**
 * AWS Signature Version 4 (header-based), as specified by AWS. Pure: the caller passes the date.
 * - canonical URI: given already encoded (S3 encodes each path segment once, never twice);
 * - canonical query: parameters sorted by name, names and values RFC 3986 encoded ("" values kept as "k=");
 * - canonical headers: lower-case names, trimmed values, sorted; the same list is the SignedHeaders.
 * Verified against AWS's published examples in tests/recording-storage-sigv4.test.cjs.
 */
export function signV4(r: { method: string; path: string; query?: Record<string, string>; headers: Record<string, string>; payloadHash: string;
  amzDate: string; region: string; service: string; accessKey: string; secretKey: string }) {
  const day = r.amzDate.slice(0, 8);
  const headers = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')]));
  const signed = Object.keys(headers).sort();
  const query = Object.entries(r.query ?? {}).map(([k, v]) => [rfc3986(k), rfc3986(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [r.method, r.path, query, ...signed.map(h => `${h}:${headers[h]}`), '', signed.join(';'), r.payloadHash].join('\n');
  const scope = `${day}/${r.region}/${r.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', r.amzDate, scope, sha256(canonical)].join('\n');
  const signingKey = signingKeyOf(r.secretKey, day, r.region, r.service);
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  return { canonical, toSign, signature, authorization: `AWS4-HMAC-SHA256 Credential=${r.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` };
}
export const signingKeyOf = (secret: string, day: string, region: string, service: string) =>
  hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), service), 'aws4_request');

/** Signs one request to the recordings bucket (path-style URL). Exported for tests. */
export function signRequest(config: StorageConfig, method: string, key: string, now = new Date(), payloadHash = 'UNSIGNED-PAYLOAD') {
  const url = new URL(`${config.endpoint}/${config.bucket}/${encodeKey(key)}`);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const { authorization } = signV4({ method, path: url.pathname, headers: { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate },
    payloadHash, amzDate, region: config.region, service: 's3', accessKey: config.accessKey, secretKey: config.secretKey });
  return { url: url.toString(), headers: { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, authorization } };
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
