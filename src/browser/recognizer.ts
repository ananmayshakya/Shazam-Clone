import { fingerprint, type FingerprintParams } from "../fingerprint/index.js";
import * as fpParams from "../fingerprint/params.js";
import type { HashEntry } from "../fingerprint/hash.js";
import { matchWithCandidates, type CandidateHistogram } from "../fingerprint/match.js";
import { RangeHashLookup } from "./range-lookup.js";
import workletUrl from "./fingerprint-worklet.ts?worker&url";
import type { VisualBatch, WorkletHashesMessage } from "./fingerprint-worklet.js";

export type { VisualBatch } from "./fingerprint-worklet.js";
export type { CandidateHistogram, HistogramBucket } from "../fingerprint/match.js";

export interface IndexedTrack {
  trackId: number;
  title: string;
  artist: string;
  license: string;
  source: "fma" | "itunes";
  previewUrl?: string;
  trackViewUrl?: string;
  artworkUrl100?: string;
}

export interface RecognitionMatch {
  track: IndexedTrack | undefined;
  trackId: number;
  score: number;
  confidence: number;
}

// Real, live-measured numbers for the "live counts" panel — never
// recomputed or estimated for display, always the actual values the pipeline
// just produced.
export interface LiveStats {
  peaksPerSecond: number;
  hashesGenerated: number;
  indexBytesFetched: number;
  candidateTrackCount: number;
}

export type RecognizerStatus =
  | { phase: "listening"; capturedSeconds: number; stats: LiveStats; candidates: CandidateHistogram[] }
  | { phase: "matched"; result: RecognitionMatch; candidates: CandidateHistogram[]; stats: LiveStats }
  | { phase: "no-match"; candidates: CandidateHistogram[]; stats: LiveStats }
  | { phase: "error"; message: string };

const fingerprintParams: FingerprintParams = {
  targetSampleRateHz: fpParams.targetSampleRateHz,
  fftSize: fpParams.fftSize,
  hopSize: fpParams.hopSize,
  peakNeighbourhoodBins: fpParams.peakNeighbourhoodBins,
  peakNeighbourhoodFrames: fpParams.peakNeighbourhoodFrames,
  targetPeaksPerSecond: fpParams.targetPeaksPerSecond,
  bandEdgesHz: fpParams.bandEdgesHz,
  targetZoneMinFrames: fpParams.targetZoneMinFrames,
  targetZoneMaxFrames: fpParams.targetZoneMaxFrames,
  fanout: fpParams.fanout,
};

// Attempt a match once this many seconds of audio have arrived, then again
// each further second, up to MAX_MATCH_SECONDS. Mirrors the worklet's
// once-per-second analysis cadence.
const FIRST_MATCH_ATTEMPT_SECONDS = 3;
const MAX_MATCH_SECONDS = 12;

// Loads the sharded index + track catalog once, then drives recognition
// attempts from any of the three input sources against the same
// fingerprint()/match() pipeline Node uses. The mic and built-in-player paths
// route audio through the AudioWorklet; file upload fingerprints the decoded
// buffer directly on the main thread since it has no real-time deadline.
export class Recognizer {
  private lookup: RangeHashLookup | undefined;
  private tracks: IndexedTrack[] = [];
  private tracksById = new Map<number, IndexedTrack>();

  private audioContext: AudioContext | undefined;
  private workletNode: AudioWorkletNode | undefined;
  private micStream: MediaStream | undefined;
  private attemptedSeconds = 0;
  private running = false;
  private indexBytesFetched = 0;
  private lastCandidates: CandidateHistogram[] = [];

  async init(indexUrls: readonly string[], tracksUrl: string): Promise<void> {
    const [lookup, tracks] = await Promise.all([
      RangeHashLookup.load(indexUrls),
      fetch(tracksUrl).then((r) => r.json() as Promise<IndexedTrack[]>),
    ]);
    this.lookup = lookup;
    this.tracks = tracks;
    this.tracksById = new Map(tracks.map((t) => [t.trackId, t]));
  }

  get catalog(): readonly IndexedTrack[] {
    return this.tracks;
  }

  // Reads back the AudioContext's actual sample rate — never assume the
  // requested rate was honoured. Undefined until listening or playback starts.
  get actualSampleRateHz(): number | undefined {
    return this.audioContext?.sampleRate;
  }

  isRunning(): boolean {
    return this.running;
  }

  async startMicrophone(
    onStatus: (status: RecognizerStatus) => void,
    onVisual?: (visual: VisualBatch) => void,
  ): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (err) {
      onStatus({ phase: "error", message: describeMicError(err) });
      return;
    }
    this.micStream = stream;
    const audioContext = new AudioContext();
    const source = audioContext.createMediaStreamSource(stream);
    await this.runWorkletSession(audioContext, source, onStatus, onVisual);
  }

  // Routes an <audio> element's output through the identical worklet path the
  // mic uses, so the demo exercises the real query pipeline rather than a
  // shortcut. `audioEl` must already have a src set and be ready to play.
  async startPlayer(
    audioEl: HTMLAudioElement,
    onStatus: (status: RecognizerStatus) => void,
    onVisual?: (visual: VisualBatch) => void,
  ): Promise<void> {
    const audioContext = new AudioContext();
    const source = audioContext.createMediaElementSource(audioEl);
    // Connect to destination too, so the track is actually audible — this is
    // a loopback demo, not a silent analysis pass.
    source.connect(audioContext.destination);
    await audioEl.play();
    await this.runWorkletSession(audioContext, source, onStatus, onVisual);
  }

  // File upload has no real-time deadline, so it skips the worklet entirely:
  // decode, fingerprint on the main thread, match once. No live visuals — the
  // whole clip is analysed instantly, there's nothing to scroll — but the
  // offset histogram is still real and worth returning.
  async recognizeFile(
    file: File,
  ): Promise<{ match: RecognitionMatch | undefined; candidates: CandidateHistogram[] }> {
    if (!this.lookup) {
      throw new Error("Recognizer.init() must complete before recognizing");
    }
    this.indexBytesFetched = 0;
    const audioContext = new AudioContext();
    try {
      const arrayBuffer = await file.arrayBuffer();
      const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
      const samples = mixToMono(audioBuffer);
      const hashes = fingerprint(samples, audioBuffer.sampleRate, fingerprintParams);
      return await this.attemptMatch(hashes);
    } finally {
      await audioContext.close();
    }
  }

  stop(): void {
    this.running = false;
    this.workletNode?.port.postMessage({ type: "stop" });
    this.workletNode?.disconnect();
    this.workletNode = undefined;
    this.micStream?.getTracks().forEach((t) => {
      t.stop();
    });
    this.micStream = undefined;
    void this.audioContext?.close();
    this.audioContext = undefined;
    this.attemptedSeconds = 0;
  }

  private async runWorkletSession(
    audioContext: AudioContext,
    source: AudioNode,
    onStatus: (status: RecognizerStatus) => void,
    onVisual: ((visual: VisualBatch) => void) | undefined,
  ): Promise<void> {
    this.audioContext = audioContext;
    this.attemptedSeconds = 0;
    this.running = true;
    this.indexBytesFetched = 0;
    this.lastCandidates = [];

    await audioContext.audioWorklet.addModule(workletUrl);
    const workletNode = new AudioWorkletNode(audioContext, "fingerprint-processor");
    this.workletNode = workletNode;
    source.connect(workletNode);
    // Keep the node "pulled" by the graph; it writes silence (no output data
    // is ever written, so the default zeroed output passes through).
    workletNode.connect(audioContext.destination);

    workletNode.port.onmessage = (event: MessageEvent<WorkletHashesMessage>) => {
      if (!this.running) {
        return;
      }
      const { capturedSeconds, hashes, visual } = event.data;
      onVisual?.(visual);
      // The worklet batches one analysis tick per ANALYSIS_INTERVAL_SECONDS
      // (currently 1s), so a batch's peak count doubles as its per-second rate.
      const statsFor = (candidates: CandidateHistogram[]): LiveStats => ({
        peaksPerSecond: visual.peaks.length,
        hashesGenerated: hashes.length,
        indexBytesFetched: this.indexBytesFetched,
        candidateTrackCount: candidates.length,
      });
      onStatus({
        phase: "listening",
        capturedSeconds,
        candidates: this.lastCandidates,
        stats: statsFor(this.lastCandidates),
      });

      const nextAttemptAt = this.attemptedSeconds === 0 ? FIRST_MATCH_ATTEMPT_SECONDS : this.attemptedSeconds + 1;
      if (capturedSeconds < nextAttemptAt) {
        return;
      }
      this.attemptedSeconds = Math.floor(capturedSeconds);

      void this.attemptMatch(hashes).then(({ match, candidates }) => {
        this.lastCandidates = candidates;
        if (!this.running) {
          return;
        }
        if (match) {
          this.running = false;
          onStatus({ phase: "matched", result: match, candidates, stats: statsFor(candidates) });
          this.stop();
          return;
        }
        if (capturedSeconds >= MAX_MATCH_SECONDS) {
          this.running = false;
          onStatus({ phase: "no-match", candidates, stats: statsFor(candidates) });
          this.stop();
        }
      });
    };
  }

  private async attemptMatch(
    hashes: HashEntry[],
  ): Promise<{ match: RecognitionMatch | undefined; candidates: CandidateHistogram[] }> {
    if (!this.lookup) {
      throw new Error("Recognizer.init() must complete before recognizing");
    }
    // Coalesce this attempt's range requests and warm the block cache before
    // matching, so match()'s per-hash lookup.get() calls are cache hits and
    // the transfer stats below are complete and accurate for the panel.
    const uniqueHashes = [...new Set(hashes.map((h) => h.hash))];
    const prefetchStats = await this.lookup.prefetch(uniqueHashes);
    this.indexBytesFetched += prefetchStats.bytesTransferred;

    const { results, candidates } = await matchWithCandidates(hashes, this.lookup, {
      minScore: fpParams.matchMinScore,
      minConfidence: fpParams.matchMinConfidence,
    });
    const best = results[0];
    const match = best
      ? {
          track: this.tracksById.get(best.trackId),
          trackId: best.trackId,
          score: best.score,
          confidence: best.confidence,
        }
      : undefined;
    return { match, candidates };
  }
}

function mixToMono(buffer: AudioBuffer): Float32Array {
  if (buffer.numberOfChannels === 1) {
    return buffer.getChannelData(0);
  }
  const mixed = new Float32Array(buffer.length);
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < buffer.length; i += 1) {
      const current = mixed[i] as number;
      mixed[i] = current + (data[i] as number) / buffer.numberOfChannels;
    }
  }
  return mixed;
}

function describeMicError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError") {
      return "Microphone access was denied. Allow microphone access in your browser's site settings and try again.";
    }
    if (err.name === "NotFoundError") {
      return "No microphone was found on this device.";
    }
    return `Microphone error: ${err.name}`;
  }
  return `Microphone error: ${String(err)}`;
}
