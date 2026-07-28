import { readFileSync } from "node:fs";

// Minimal 16-bit PCM mono WAV reader. Test-only infrastructure for loading
// committed fixtures — the fingerprinting pipeline itself never touches file
// formats, only Float32Array samples.
export function readWavFixture(path: string): { samples: Float32Array; sampleRateHz: number } {
  const buffer = readFileSync(path);
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`${path} is not a RIFF/WAVE file`);
  }

  let offset = 12;
  let sampleRateHz = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;
    if (chunkId === "fmt ") {
      sampleRateHz = buffer.readUInt32LE(bodyOffset + 4);
      bitsPerSample = buffer.readUInt16LE(bodyOffset + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyOffset;
      dataSize = chunkSize;
    }
    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || bitsPerSample !== 16) {
    throw new Error(`${path} must be a 16-bit PCM WAV`);
  }

  const sampleCount = dataSize / 2;
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = buffer.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return { samples, sampleRateHz };
}
