import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { decodeToFloat32Mono } from "./decodeAudio.js";
import { mulberry32 } from "./rng.js";

// Synthetic, seeded degradations for the accuracy benchmark. Every function
// here is deterministic given its seed so a result can be reproduced later.

function rms(samples: Float32Array): number {
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i += 1) {
    sumSquares += (samples[i] as number) ** 2;
  }
  return Math.sqrt(sumSquares / samples.length);
}

// White noise, mean 0, generated from the seeded RNG (Box-Muller for an
// approximately Gaussian, rather than uniform, amplitude distribution).
function generateWhiteNoise(length: number, seed: number): Float32Array {
  const rng = mulberry32(seed);
  const noise = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const u1 = Math.max(rng(), Number.EPSILON);
    const u2 = rng();
    noise[i] = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
  return noise;
}

// Pink noise (1/f power spectrum) via Paul Kellet's refined economy filter
// over seeded white noise. A far better stand-in for room/crowd noise than
// white noise, which has no low-frequency weighting.
function generatePinkNoise(length: number, seed: number): Float32Array {
  const white = generateWhiteNoise(length, seed);
  const pink = new Float32Array(length);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i += 1) {
    const w = white[i] as number;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    const out = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
    pink[i] = out * 0.11;
  }
  return pink;
}

// Adds noise scaled to hit an exact target SNR, computed from the measured
// RMS of the signal and of the raw generated noise (never a hardcoded
// amplitude, which would give a different true SNR per track).
export function addNoiseAtSnr(
  samples: Float32Array,
  snrDb: number,
  kind: "white" | "pink",
  seed: number,
): Float32Array {
  const noise = kind === "white" ? generateWhiteNoise(samples.length, seed) : generatePinkNoise(samples.length, seed);
  const signalRms = rms(samples);
  const noiseRms = rms(noise);
  const targetNoiseRms = signalRms / 10 ** (snrDb / 20);
  const scale = noiseRms > 0 ? targetNoiseRms / noiseRms : 0;

  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = (samples[i] as number) + (noise[i] as number) * scale;
  }
  return out;
}

export function attenuateVolume(samples: Float32Array, factor: number): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = (samples[i] as number) * factor;
  }
  return out;
}

function writeWav16(samples: Float32Array, sampleRateHz: number): Buffer {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRateHz, 24);
  buffer.writeUInt32LE(sampleRateHz * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] as number));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buffer;
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", ["-v", "error", "-y", ...args]);
    let stderr = "";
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
      resolve();
    });
  });
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "shazam-degrade-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Re-encodes to MP3 at the given bitrate and decodes back, so the query
// carries real codec artifacts rather than a simulation of them.
export async function degradeCodecMp3(
  samples: Float32Array,
  sampleRateHz: number,
  bitrateKbps: number,
): Promise<Float32Array> {
  return withTempDir(async (dir) => {
    const wavPath = path.join(dir, "in.wav");
    const mp3Path = path.join(dir, "out.mp3");
    await writeFile(wavPath, writeWav16(samples, sampleRateHz));
    await runFfmpeg(["-i", wavPath, "-b:a", `${String(bitrateKbps)}k`, mp3Path]);
    return decodeToFloat32Mono(mp3Path);
  });
}

// Changes playback speed by `factor` (e.g. 1.02 = 2% faster) without pitch
// shift, via ffmpeg's atempo filter — simulates turntable/streaming speed
// drift.
export async function degradeTimeStretch(
  samples: Float32Array,
  sampleRateHz: number,
  factor: number,
): Promise<Float32Array> {
  return withTempDir(async (dir) => {
    const inPath = path.join(dir, "in.wav");
    const outPath = path.join(dir, "out.wav");
    await writeFile(inPath, writeWav16(samples, sampleRateHz));
    await runFfmpeg(["-i", inPath, "-filter:a", `atempo=${String(factor)}`, outPath]);
    return decodeToFloat32Mono(outPath);
  });
}
