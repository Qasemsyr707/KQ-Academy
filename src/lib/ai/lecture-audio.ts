import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openRecording } from '@/lib/recording-storage';
import type { AudioChunk } from '@/lib/ai/providers';

/**
 * Audio for transcription. The recording's original file is read from the PRIVATE storage (never via a
 * public or Bunny URL), copied to a temporary file, and ffmpeg (FFMPEG_PATH) cuts mono 16 kHz audio chunks
 * that overlap by 10 s so no word is cut at a boundary. Temporary files are always deleted.
 * Without ffmpeg the job stops with NEEDS_REVIEW ("audio_extractor_missing"); it never sends video.
 */
export type PartSource = { recordingId: string; part: number; objectKey: string; durationMs: number };
export type ExtractedChunk = AudioChunk & { offsetMs: number };
export interface AudioExtractor { chunks(source: PartSource, chunkMs: number, overlapMs: number): AsyncIterable<ExtractedChunk> }

export class AudioError extends Error {
  constructor(public readonly transient: boolean, public readonly code: string) { super(code); }
}

const run = promisify(execFile);

export function ffmpegExtractor(bin = process.env.FFMPEG_PATH?.trim()): AudioExtractor | null {
  if (!bin) return null;
  return {
    async *chunks(source, chunkMs, overlapMs) {
      const dir = await mkdtemp(path.join(tmpdir(), 'kq-ai-'));
      try {
        const input = path.join(dir, 'source.mp4');
        let body;
        try { body = (await openRecording(source.objectKey)).body; }
        catch (e) { throw new AudioError((e as { code?: string }).code !== 'storage_missing', 'source_unavailable'); }
        await pipeline(Readable.fromWeb(body as never), createWriteStream(input));
        for (let at = 0; at < source.durationMs; at += chunkMs) {
          const out = path.join(dir, `chunk-${at}.mp3`);
          const len = Math.min(chunkMs + overlapMs, source.durationMs - at);
          await run(bin, ['-nostdin', '-v', 'error', '-ss', String(at / 1000), '-t', String(len / 1000), '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-y', out], { timeout: 600_000 })
            .catch(() => { throw new AudioError(false, 'audio_extract_failed'); });
          const bytes = new Uint8Array(await readFile(out));
          await rm(out, { force: true });
          yield { bytes, mime: 'audio/mpeg', durationMs: len, offsetMs: at };
        }
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}

let override: AudioExtractor | null | undefined;
/** Tests inject a local extractor (fixture bytes); production uses ffmpeg. */
export function setAudioExtractorForTest(x: AudioExtractor | null | undefined) { override = x; }
export const audioExtractor = () => (override !== undefined ? override : ffmpegExtractor());
