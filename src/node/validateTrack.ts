import { spawn } from "node:child_process";

const SAMPLE_RATE_HZ = 44100;
const BYTES_PER_SAMPLE = 2; // s16le, mono
const MIN_DURATION_SECONDS = 25;
const MAX_DURATION_SECONDS = 35;
// RMS on a 16-bit full-scale signal (32768); anything below this is silence
// or a decode artifact rather than program audio.
const MIN_RMS = 50;

export interface ValidationResult {
  ok: boolean;
  reason?: string;
  durationSeconds?: number;
  rms?: number;
}

// Stream-decodes an MP3 to raw PCM via ffmpeg and checks it decodes cleanly,
// runs the expected length, and isn't silent. Never writes PCM to disk —
// 8,000 decoded tracks would be tens of gigabytes we don't need.
export function validateTrack(mp3Path: string): Promise<ValidationResult> {
  return new Promise((resolve) => {
    const ffmpeg = spawn("ffmpeg", [
      "-v",
      "error",
      "-i",
      mp3Path,
      "-f",
      "s16le",
      "-acodec",
      "pcm_s16le",
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE_HZ),
      "-",
    ]);

    let totalSamples = 0;
    let sumSquares = 0;
    let leftoverByte: number | null = null;
    let stderr = "";
    let settled = false;

    const finish = (result: ValidationResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    ffmpeg.stdout.on("data", (chunk: Buffer) => {
      // Consume PCM as it arrives — an unread stdout pipe fills and ffmpeg
      // hangs forever with no error.
      let offset = 0;
      let buf = chunk;
      if (leftoverByte !== null) {
        buf = Buffer.concat([Buffer.from([leftoverByte]), chunk]);
        leftoverByte = null;
      }
      const usableLength = buf.length - (buf.length % BYTES_PER_SAMPLE);
      if (buf.length % BYTES_PER_SAMPLE === 1) {
        leftoverByte = buf[buf.length - 1] ?? null;
      }
      for (; offset < usableLength; offset += BYTES_PER_SAMPLE) {
        const sample = buf.readInt16LE(offset);
        sumSquares += sample * sample;
        totalSamples += 1;
      }
    });

    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    ffmpeg.on("error", (err) => {
      finish({ ok: false, reason: `ffmpeg failed to start: ${err.message}` });
    });

    ffmpeg.on("close", (code) => {
      if (code !== 0) {
        finish({
          ok: false,
          reason: `ffmpeg exited ${String(code)}: ${stderr.trim() || "no stderr"}`,
        });
        return;
      }
      if (totalSamples === 0) {
        finish({ ok: false, reason: "decoded zero samples" });
        return;
      }
      const durationSeconds = totalSamples / SAMPLE_RATE_HZ;
      const rms = Math.sqrt(sumSquares / totalSamples);
      if (durationSeconds < MIN_DURATION_SECONDS || durationSeconds > MAX_DURATION_SECONDS) {
        finish({
          ok: false,
          reason: `duration ${durationSeconds.toFixed(2)}s outside [${String(
            MIN_DURATION_SECONDS,
          )}, ${String(MAX_DURATION_SECONDS)}]`,
          durationSeconds,
          rms,
        });
        return;
      }
      if (rms < MIN_RMS) {
        finish({
          ok: false,
          reason: `rms ${rms.toFixed(2)} below silence threshold ${String(MIN_RMS)}`,
          durationSeconds,
          rms,
        });
        return;
      }
      finish({ ok: true, durationSeconds, rms });
    });
  });
}
