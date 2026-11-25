/* eslint-disable @typescript-eslint/no-require-imports */
// AWS Signature V4 used for the private recordings bucket (S3 / R2), checked against values PUBLISHED by AWS
// (not against our own output): the S3 developer guide's header-signing examples, the SigV4 test suite's
// "get-vanilla" case and the documented signing-key derivation. No network access.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');
const s = loadTs('../src/lib/recording-storage.ts');

const S3_EXAMPLE = { accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 's3', amzDate: '20130524T000000Z' };
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('signing key derivation — AWS documented example', () => {
  assert.equal(s.signingKeyOf('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20120215', 'us-east-1', 'iam').toString('hex'),
    'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
});

test('SigV4 test suite: get-vanilla', () => {
  const r = s.signV4({ method: 'GET', path: '/', headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' }, payloadHash: EMPTY,
    amzDate: '20150830T123600Z', region: 'us-east-1', service: 'service', accessKey: 'AKIDEXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' });
  assert.equal(r.signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  assert.equal(r.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

test('S3 developer guide: GET Bucket Lifecycle (same signed headers as our requests)', () => {
  const r = s.signV4({ ...S3_EXAMPLE, method: 'GET', path: '/', query: { lifecycle: '' },
    headers: { host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': EMPTY, 'x-amz-date': S3_EXAMPLE.amzDate }, payloadHash: EMPTY });
  assert.equal(r.canonical, `GET\n/\nlifecycle=\nhost:examplebucket.s3.amazonaws.com\nx-amz-content-sha256:${EMPTY}\nx-amz-date:20130524T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n${EMPTY}`);
  assert.equal(r.signature, 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543');
});

test('S3 developer guide: GET Bucket (List Objects) with a sorted query', () => {
  const r = s.signV4({ ...S3_EXAMPLE, method: 'GET', path: '/', query: { prefix: 'J', 'max-keys': '2' },
    headers: { host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': EMPTY, 'x-amz-date': S3_EXAMPLE.amzDate }, payloadHash: EMPTY });
  assert.equal(r.signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});

test('recording requests: path-style URL, host with port, one-time segment encoding, UNSIGNED-PAYLOAD', () => {
  const cfg = { endpoint: 'http://127.0.0.1:9000', region: 'auto', bucket: 'kq-rec', accessKey: 'AK', secretKey: 'SK' };
  const at = new Date('2026-11-25T10:20:30.456Z');
  const r = s.signRequest(cfg, 'HEAD', 'recordings/cls_1/rec-2/part-1.mp4', at);
  assert.equal(r.url, 'http://127.0.0.1:9000/kq-rec/recordings/cls_1/rec-2/part-1.mp4');
  assert.equal(r.headers['x-amz-date'], '20261125T102030Z');
  assert.match(r.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AK\/20261125\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  // Same inputs through the generic signer → the very same signature (signRequest adds nothing unsigned).
  const g = s.signV4({ method: 'HEAD', path: '/kq-rec/recordings/cls_1/rec-2/part-1.mp4', headers: { host: '127.0.0.1:9000', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': '20261125T102030Z' },
    payloadHash: 'UNSIGNED-PAYLOAD', amzDate: '20261125T102030Z', region: 'auto', service: 's3', accessKey: 'AK', secretKey: 'SK' });
  assert.equal(r.headers.authorization, g.authorization);
});

test('storage configuration refuses unsafe endpoints and keys', () => {
  const env = { RECORDING_S3_BUCKET: 'kq-rec', RECORDING_S3_ACCESS_KEY: 'a', RECORDING_S3_SECRET_KEY: 'b' };
  assert.equal(s.storageConfig({ ...env, RECORDING_S3_ENDPOINT: 'http://r2.example.com' }), null, 'plain http only on loopback');
  assert.equal(s.storageConfig({ ...env, RECORDING_S3_ENDPOINT: 'https://u:p@r2.example.com' }), null, 'no credentials in the URL');
  assert.equal(s.storageConfig({ ...env, RECORDING_S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com' }).region, 'auto');
  assert.equal(s.isRecordingKey('recordings/a/b/part-1.mp4'), true);
  for (const bad of ['../etc/passwd', 'recordings/a/../b/part-1.mp4', 'recordings/a/b/part-1.mp4?x=1', 'other/a/b/part-1.mp4']) assert.equal(s.isRecordingKey(bad), false, bad);
});
