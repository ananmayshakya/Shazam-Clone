// Shared 8-byte index record layout — used by the Node index builder to
// write dist/index.bin and by the matcher (both the in-memory Node lookup
// and the browser's HTTP range-request lookup) to read it back. Living here,
// not in src/node/, is what lets the browser decode records without pulling
// in any Node-only code.

export interface PackedRecord {
  trackId: number;
  frameOffset: number;
}

export const RECORD_BYTE_LENGTH = 8;

const trackIdBits = 20;
const maxTrackId = (1 << trackIdBits) - 1; // 1,048,575
const frameOffsetBits = 12;
const maxFrameOffset = (1 << frameOffsetBits) - 1; // 4095, ~95s at hopSize=256/11025Hz

// Packs the second 32-bit word of a record: trackId in bits 0-19, frameOffset
// in bits 20-31. Throws rather than truncating silently, matching hash.ts's
// packHash — a corrupted trackId/offset should fail loudly, not produce a
// plausible-looking wrong record.
export function packRecordWord(trackId: number, frameOffset: number): number {
  if (trackId < 0 || trackId > maxTrackId || frameOffset < 0 || frameOffset > maxFrameOffset) {
    throw new Error(
      `record component out of range: trackId=${trackId} frameOffset=${frameOffset}`,
    );
  }
  return ((trackId | (frameOffset << trackIdBits)) >>> 0);
}

// Inverse of packRecordWord.
export function unpackRecordWord(word: number): PackedRecord {
  return {
    trackId: word & maxTrackId,
    frameOffset: (word >>> trackIdBits) & maxFrameOffset,
  };
}
