import * as fpParams from "../fingerprint/params.js";
import type { CandidateHistogram } from "../fingerprint/match.js";
import type { VisualBatch, VisualPeak } from "./fingerprint-worklet.js";

// Original (undownsampled) spectrogram bin index -> its centre frequency,
// Hz. Bin b of an fftSize-point real FFT covers b * sampleRateHz / fftSize.
function binToHz(binIndex: number): number {
  return (binIndex * fpParams.targetSampleRateHz) / fpParams.fftSize;
}

const minDisplayHz = 40;
const maxDisplayHz = fpParams.targetSampleRateHz / 2;
const logMinHz = Math.log(minDisplayHz);
const logMaxHz = Math.log(maxDisplayHz);

// Maps a frequency to a [0, 1] fraction of the display's vertical extent,
// low frequency at the bottom. Log-scaled because most musically-identifying
// energy sits in the lower few hundred Hz to a few kHz — a linear axis would
// waste most of the canvas on a nearly-silent top half.
function hzToYFraction(hz: number): number {
  const clamped = Math.min(Math.max(hz, minDisplayHz), maxDisplayHz);
  return 1 - (Math.log(clamped) - logMinHz) / (logMaxHz - logMinHz);
}

// The original bin index a downsampled display bucket `i` (of `displayBinCount`
// buckets grouping `originalBinCount` original bins) is centred on. Mirrors
// the worklet's downsampleFrameToDb grouping exactly, so peaks (sent in
// original bin space) and the spectrogram image (sent downsampled) land on
// the same y position for the same frequency.
function displayBucketCentreHz(bucketIndex: number, displayBinCount: number, originalBinCount: number): number {
  const lo = Math.floor((bucketIndex * originalBinCount) / displayBinCount);
  const hi = Math.max(lo + 1, Math.floor(((bucketIndex + 1) * originalBinCount) / displayBinCount));
  return binToHz((lo + hi - 1) / 2);
}

// magma-ish colour ramp: a handful of hand-picked stops, linearly
// interpolated. Perceptually uniform-ish and monotonic in lightness, unlike a
// rainbow map, which would read banding as structure that isn't there.
const colorStops: [number, number, number][] = [
  [0, 0, 4],
  [40, 11, 84],
  [101, 21, 110],
  [159, 42, 99],
  [212, 72, 66],
  [245, 125, 21],
  [250, 193, 39],
  [252, 253, 191],
];

function magmaColor(t: number): string {
  const clamped = Math.min(Math.max(t, 0), 1);
  const scaled = clamped * (colorStops.length - 1);
  const i = Math.min(Math.floor(scaled), colorStops.length - 2);
  const frac = scaled - i;
  const a = colorStops[i] as [number, number, number];
  const b = colorStops[i + 1] as [number, number, number];
  const r = Math.round(a[0] + (b[0] - a[0]) * frac);
  const g = Math.round(a[1] + (b[1] - a[1]) * frac);
  const bl = Math.round(a[2] + (b[2] - a[2]) * frac);
  return `rgb(${String(r)},${String(g)},${String(bl)})`;
}

// Scrolling spectrogram with a constellation overlay, drawn straight into the
// canvas pixels (not tracked as separate DOM/vector state) so that blitting
// the canvas left to scroll automatically carries the peaks and constellation
// lines along with the spectrogram column they belong to. Only pairs whose
// anchor and target both land within the same drawn batch get a line — the
// target can be up to ~1.5s ahead of the anchor, which usually still lands in
// the same once-a-second batch or the very next one; a pair split further
// than that is simply not drawn, rather than drawing a misleading line to a
// column already scrolled off-screen.
export class SpectrogramView {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private cssWidth = 0;
  private cssHeight = 0;
  private pixelRatio = 1;
  private columnPx = 2;
  private rollingMaxDb = -60;
  private lastPeaks: VisualPeak[] = [];

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("2D canvas context unavailable");
    }
    this.ctx = ctx;
    this.resize(canvas.clientWidth || 600, canvas.clientHeight || 220);
  }

  // Call on layout changes (resize / orientation change / narrow-width
  // breakpoint). Clears and rescales the backing buffer for the current
  // devicePixelRatio so retina displays don't render blurry.
  resize(cssWidth: number, cssHeight: number, columnPx = this.columnPx): void {
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.columnPx = columnPx;
    this.pixelRatio = window.devicePixelRatio || 1;
    // Only the backing pixel buffer is sized here — CSS layout size stays
    // whatever the page's stylesheet gives the canvas (e.g. width: 100%), so
    // this can't fight the page's own responsive layout.
    this.canvas.width = Math.round(cssWidth * this.pixelRatio);
    this.canvas.height = Math.round(cssHeight * this.pixelRatio);
    this.ctx.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    this.ctx.fillStyle = "#05010c";
    this.ctx.fillRect(0, 0, cssWidth, cssHeight);
  }

  reset(): void {
    this.rollingMaxDb = -60;
    this.lastPeaks = [];
    this.ctx.fillStyle = "#05010c";
    this.ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
  }

  // Renders one worklet batch: scrolls the existing image left by the new
  // columns' width, draws each new column plus its peaks, then draws
  // constellation lines for pairs fully contained in this batch.
  drawBatch(batch: VisualBatch): void {
    const { ctx, cssWidth, cssHeight, columnPx } = this;
    const { frameCount, displayBinCount, originalBinCount, spectrumDb, peaks, constellationPairs } = batch;
    if (frameCount === 0) {
      return;
    }

    const shiftPx = frameCount * columnPx;
    if (shiftPx < cssWidth) {
      ctx.drawImage(this.canvas, shiftPx * this.pixelRatio, 0, (cssWidth - shiftPx) * this.pixelRatio, cssHeight * this.pixelRatio, 0, 0, cssWidth - shiftPx, cssHeight);
    }
    ctx.fillStyle = "#05010c";
    ctx.fillRect(Math.max(0, cssWidth - shiftPx), 0, Math.min(shiftPx, cssWidth), cssHeight);

    const columnXOf = (frameIndex: number): number =>
      cssWidth - (batch.firstFrameIndex + frameCount - frameIndex) * columnPx;

    for (let f = 0; f < frameCount; f += 1) {
      const x = columnXOf(batch.firstFrameIndex + f);
      if (x + columnPx < 0) {
        continue;
      }
      const frameOffset = f * displayBinCount;
      for (let bin = 0; bin < displayBinCount; bin += 1) {
        const db = spectrumDb[frameOffset + bin] as number;
        this.rollingMaxDb = Math.max(this.rollingMaxDb * 0.999, db);
        const normalized = (db - (this.rollingMaxDb - 55)) / 55;
        const hz = displayBucketCentreHz(bin, displayBinCount, originalBinCount);
        const y0 = hzToYFraction(hz) * cssHeight;
        const hzNext = displayBucketCentreHz(bin + 1, displayBinCount, originalBinCount);
        const y1 = hzToYFraction(hzNext) * cssHeight;
        const top = Math.min(y0, y1);
        const height = Math.max(1, Math.abs(y1 - y0));
        ctx.fillStyle = magmaColor(normalized);
        ctx.fillRect(x, top, columnPx + 1, height);
      }
    }

    ctx.fillStyle = "rgba(255,255,255,0.9)";
    for (const peak of peaks) {
      const x = columnXOf(peak.frameIndex);
      if (x < -2 || x > cssWidth + 2) {
        continue;
      }
      const y = hzToYFraction(binToHz(peak.binIndex)) * cssHeight;
      ctx.beginPath();
      ctx.arc(x, y, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = "rgba(120,200,255,0.28)";
    ctx.lineWidth = 1;
    for (const pair of constellationPairs) {
      if (pair.targetFrameIndex >= batch.firstFrameIndex + frameCount) {
        continue;
      }
      const ax = columnXOf(pair.anchorFrameIndex);
      const tx = columnXOf(pair.targetFrameIndex);
      if (Math.max(ax, tx) < -2 || Math.min(ax, tx) > cssWidth + 2) {
        continue;
      }
      const ay = hzToYFraction(binToHz(pair.anchorBinIndex)) * cssHeight;
      const ty = hzToYFraction(binToHz(pair.targetBinIndex)) * cssHeight;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(tx, ty);
      ctx.stroke();
    }

    this.lastPeaks = peaks;
  }

  get mostRecentPeakCount(): number {
    return this.lastPeaks.length;
  }
}

// Draws the offset-delta histogram for one candidate track: a coherent spike
// on a true match, a flat scatter on a rejection. Bars are the raw bucket
// counts already computed by matchWithCandidates — nothing here is
// recomputed or estimated.
export class HistogramView {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private cssWidth = 0;
  private cssHeight = 0;
  private pixelRatio = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("2D canvas context unavailable");
    }
    this.ctx = ctx;
    this.resize(canvas.clientWidth || 300, canvas.clientHeight || 120);
  }

  resize(cssWidth: number, cssHeight: number): void {
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.pixelRatio = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(cssWidth * this.pixelRatio);
    this.canvas.height = Math.round(cssHeight * this.pixelRatio);
    this.ctx.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
  }

  draw(candidate: CandidateHistogram | undefined, label: string, accepted: boolean): void {
    const { ctx, cssWidth, cssHeight } = this;
    ctx.fillStyle = "#0b0714";
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    ctx.fillStyle = "#9aa0b4";
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillText(label, 6, 12);

    if (!candidate || candidate.histogram.length === 0) {
      ctx.fillStyle = "#5a5f72";
      ctx.fillText("no data yet", 6, cssHeight / 2);
      return;
    }

    const plotTop = 18;
    const plotHeight = cssHeight - plotTop - 16;
    const maxCount = candidate.histogram.reduce((m, b) => Math.max(m, b.count), 1);
    const offsets = candidate.histogram.map((b) => b.offsetDelta);
    const minOffset = Math.min(...offsets);
    const maxOffset = Math.max(...offsets);
    const span = Math.max(1, maxOffset - minOffset);
    const barWidth = Math.max(1, cssWidth / Math.max(20, candidate.histogram.length));

    ctx.fillStyle = accepted ? "#3ee089" : "#4a5578";
    for (const bucket of candidate.histogram) {
      const xFrac = (bucket.offsetDelta - minOffset) / span;
      const x = xFrac * (cssWidth - barWidth);
      const h = (bucket.count / maxCount) * plotHeight;
      ctx.fillRect(x, plotTop + plotHeight - h, barWidth, h);
    }

    ctx.fillStyle = "#5a5f72";
    ctx.font = "9px system-ui, sans-serif";
    ctx.fillText("offset (frames) →", cssWidth - 90, plotTop + plotHeight + 10);
    ctx.save();
    ctx.translate(8, plotTop + plotHeight);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText("votes", 0, 0);
    ctx.restore();

    ctx.fillStyle = accepted ? "#3ee089" : "#c9cddc";
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillText(
      `score=${String(candidate.bestCount)} confidence=${candidate.confidence.toFixed(2)}${accepted ? " (matched)" : ""}`,
      6,
      cssHeight - 4,
    );
  }
}
