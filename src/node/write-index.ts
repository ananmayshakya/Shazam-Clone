import { existsSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { RECORD_BYTE_LENGTH } from "../fingerprint/record.js";
import { buildShardedIndex } from "../fingerprint/shardIndex.js";

// Wraps the plain sorted-records dist/index.bin with the header +
// sparse table the browser's range reader needs (see indexFormat.ts), without
// re-running the multi-hour fingerprinting build. dist/index.bin itself is
// left untouched, so it stays available as the plain format for local
// in-memory testing (identify.ts, benchmark.ts).
async function main(): Promise<void> {
  const distDir = path.join(process.cwd(), "dist");
  const inputPath = path.join(distDir, "index.bin");
  const outputPath = path.join(distDir, "index.sharded.bin");

  if (existsSync(outputPath)) {
    console.error(
      `HARD STOP: ${outputPath} already exists. Overwriting an existing index file needs explicit ` +
        `confirmation (rules.md rule 2). Remove it yourself first if you want to rebuild.`,
    );
    process.exitCode = 1;
    return;
  }

  const records = await readFile(inputPath);
  if (records.length % RECORD_BYTE_LENGTH !== 0) {
    throw new Error(
      `${inputPath} size ${String(records.length)} is not divisible by ${String(RECORD_BYTE_LENGTH)}`,
    );
  }

  const recordCount = records.length / RECORD_BYTE_LENGTH;
  let sorted = true;
  for (let i = 1; i < recordCount; i += 1) {
    if (
      records.readUInt32LE(i * RECORD_BYTE_LENGTH) < records.readUInt32LE((i - 1) * RECORD_BYTE_LENGTH)
    ) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    console.error(`HARD STOP: ${inputPath} is not sorted by hash. Refusing to shard it.`);
    process.exitCode = 1;
    return;
  }

  const sharded = buildShardedIndex(records);
  await writeFile(outputPath, sharded);

  const fileSizeBytes = statSync(outputPath).size;
  console.log(
    `dist/index.sharded.bin: ${String(recordCount)} records, ${String(fileSizeBytes)} bytes ` +
      `(plain dist/index.bin: ${String(records.length)} bytes, left untouched)`,
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
