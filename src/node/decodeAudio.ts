import { spawn } from "node:child_process";

const SAMPLE_RATE_HZ = 44100;
const BYTES_PER_SAMPLE = 4; // f32le, mono

// Stream-decodes any ffmpeg-readable audio file to mono 32-bit float PCM at
// 44100Hz. Consumes stdout as it arrives — an unread pipe fills and ffmpeg
// hangs forever with no error. A ~30s track is under 5MB of Float32Array, so
// buffering the decoded chunks before conversion is fine; nothing here needs
// to be incremental the way the full-catalog record buffer does.
export function decodeToFloat32Mono(filePath: string): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-v",
      "error",
      "-i",
      filePath,
      "-f",
      "f32le",
      "-acodec",
      "pcm_f32le",
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE_HZ),
      "-",
    ]);

    const chunks: Buffer[] = [];
    let stderr = "";

    ffmpeg.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    ffmpeg.on("error", (err) => {
      reject(new Error(`ffmpeg failed to start: ${err.message}`));
    });

    ffmpeg.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${String(code)}: ${stderr.trim() || "no stderr"}`));
        return;
      }
      const buffer = Buffer.concat(chunks);
      const usableLength = buffer.length - (buffer.length % BYTES_PER_SAMPLE);
      const samples = new Float32Array(usableLength / BYTES_PER_SAMPLE);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = buffer.readFloatLE(i * BYTES_PER_SAMPLE);
      }
      resolve(samples);
    });
  });
}

export { SAMPLE_RATE_HZ as DECODE_SAMPLE_RATE_HZ };
