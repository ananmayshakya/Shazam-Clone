import { Recognizer, type CandidateHistogram, type IndexedTrack, type RecognizerStatus, type VisualBatch } from "./recognizer.js";
import { HistogramView, SpectrogramView } from "./visualizer.js";

// Resolved against Vite's base so these still work when the site is served
// from a sub-path (GitHub Pages project sites live at /<repo-name>/, not /).
// VITE_INDEX_FILENAMES overrides the single default filename for the Pages
// deploy, where the 115MB index exceeds GitHub's 100MB git push limit and is
// split into multiple same-origin files instead (see range-lookup.ts).
const INDEX_FILENAMES: readonly string[] = import.meta.env.VITE_INDEX_FILENAMES
  ? (import.meta.env.VITE_INDEX_FILENAMES as string).split(",")
  : ["index.sharded.bin"];
const INDEX_URLS = INDEX_FILENAMES.map((name) => `${import.meta.env.BASE_URL}${name}`);
const TRACKS_URL = `${import.meta.env.BASE_URL}catalog/tracks.json`;

type Mode = "mic" | "player" | "upload";

// How many of matchWithCandidates' top candidates get their own histogram
// panel. Reduced to 1 at narrow widths (see applyResponsiveLayout) so the
// mobile layout stacks rather than shrinking everything.
const HISTOGRAM_PANELS_WIDE = 3;
const HISTOGRAM_PANELS_NARROW = 1;
const NARROW_BREAKPOINT_PX = 480;

const bg = "#05010c";
const panelBg = "#0f0a1c";
const border = "#241c38";
const text = "#e7e8f2";
const dim = "#8a8fa8";
const accent = "#c96bff";

document.body.style.background = bg;
document.body.style.color = text;
document.body.style.margin = "0";
document.body.style.fontFamily = "system-ui, sans-serif";

const styleEl = document.createElement("style");
styleEl.textContent = `
  * { box-sizing: border-box; }
  button { font: inherit; cursor: pointer; }
  input[type="search"], input[type="file"] { font: inherit; }
  .stat-row { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .stat-tile { flex: 1 1 120px; }
  .histogram-row { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .histogram-row canvas { flex: 1 1 200px; max-width: 100%; }
  @media (max-width: ${String(NARROW_BREAKPOINT_PX)}px) {
    .histogram-row { flex-direction: column; }
    .mode-row { flex-direction: column; }
  }
`;
document.head.appendChild(styleEl);

const app = document.createElement("div");
app.style.maxWidth = "760px";
app.style.margin = "0 auto";
app.style.padding = "1rem";
document.body.appendChild(app);

const heading = document.createElement("h1");
heading.textContent = "Shazam clone";
heading.style.fontSize = "1.25rem";
heading.style.margin = "0 0 0.25rem";
app.appendChild(heading);

const subheading = document.createElement("div");
subheading.style.color = dim;
subheading.style.fontSize = "0.85rem";
subheading.style.marginBottom = "1rem";
subheading.textContent = "Spectrogram, constellation and offset-histogram voting, drawn live from the running pipeline.";
app.appendChild(subheading);

const modeRow = document.createElement("div");
modeRow.className = "mode-row";
modeRow.style.display = "flex";
modeRow.style.gap = "0.5rem";
modeRow.style.marginBottom = "1rem";
app.appendChild(modeRow);

const modeButtons: Record<Mode, HTMLButtonElement> = {
  mic: makeModeButton("Microphone"),
  player: makeModeButton("Built-in player"),
  upload: makeModeButton("File upload"),
};
for (const btn of Object.values(modeButtons)) {
  modeRow.appendChild(btn);
}

const panels: Record<Mode, HTMLDivElement> = {
  mic: document.createElement("div"),
  player: document.createElement("div"),
  upload: document.createElement("div"),
};
for (const panel of Object.values(panels)) {
  app.appendChild(panel);
}

const statusLine = document.createElement("div");
statusLine.style.margin = "1rem 0 0.5rem";
statusLine.style.fontWeight = "600";
statusLine.textContent = "Choose an input mode to begin.";
app.appendChild(statusLine);

// --- Live stats panel ---
const statLabels = ["peaks/s", "hashes generated", "index bytes fetched", "candidate tracks"] as const;
const statTiles = new Map<(typeof statLabels)[number], HTMLDivElement>();
const statRow = document.createElement("div");
statRow.className = "stat-row";
statRow.style.marginBottom = "0.75rem";
for (const label of statLabels) {
  const tile = document.createElement("div");
  tile.className = "stat-tile";
  tile.style.background = panelBg;
  tile.style.border = `1px solid ${border}`;
  tile.style.borderRadius = "6px";
  tile.style.padding = "0.4rem 0.6rem";
  const value = document.createElement("div");
  value.style.fontSize = "1.1rem";
  value.style.fontWeight = "700";
  value.textContent = "—";
  const caption = document.createElement("div");
  caption.style.fontSize = "0.7rem";
  caption.style.color = dim;
  caption.textContent = label;
  tile.append(value, caption);
  statRow.appendChild(tile);
  statTiles.set(label, value);
}
app.appendChild(statRow);

// --- Spectrogram + constellation ---
const spectrogramWrap = document.createElement("div");
spectrogramWrap.style.marginBottom = "0.75rem";
const spectrogramLabel = document.createElement("div");
spectrogramLabel.style.fontSize = "0.75rem";
spectrogramLabel.style.color = dim;
spectrogramLabel.style.marginBottom = "0.25rem";
spectrogramLabel.textContent = "Live spectrogram — dots are selected constellation peaks, lines are anchor→target hash pairs";
const spectrogramCanvas = document.createElement("canvas");
spectrogramCanvas.style.width = "100%";
spectrogramCanvas.style.height = "220px";
spectrogramCanvas.style.display = "block";
spectrogramCanvas.style.borderRadius = "6px";
spectrogramCanvas.style.border = `1px solid ${border}`;
spectrogramWrap.append(spectrogramLabel, spectrogramCanvas);
app.appendChild(spectrogramWrap);
const spectrogramView = new SpectrogramView(spectrogramCanvas);

// --- Offset histograms for the top candidate tracks ---
const histogramWrap = document.createElement("div");
histogramWrap.style.marginBottom = "0.75rem";
const histogramLabel = document.createElement("div");
histogramLabel.style.fontSize = "0.75rem";
histogramLabel.style.color = dim;
histogramLabel.style.marginBottom = "0.25rem";
histogramLabel.textContent = "Offset-delta histogram — top candidate tracks. A spike means a match; flat means noise.";
const histogramRow = document.createElement("div");
histogramRow.className = "histogram-row";
histogramWrap.append(histogramLabel, histogramRow);
app.appendChild(histogramWrap);

const histogramCanvases: HTMLCanvasElement[] = [];
const histogramViews: HistogramView[] = [];
for (let i = 0; i < HISTOGRAM_PANELS_WIDE; i += 1) {
  const canvas = document.createElement("canvas");
  canvas.style.width = "100%";
  canvas.style.height = "110px";
  canvas.style.borderRadius = "6px";
  canvas.style.border = `1px solid ${border}`;
  canvas.style.display = "block";
  histogramRow.appendChild(canvas);
  histogramCanvases.push(canvas);
  histogramViews.push(new HistogramView(canvas));
}

const resultBox = document.createElement("div");
app.appendChild(resultBox);

// Cached so a layout change (resize/orientation) can redraw the histograms
// from the last real match data instead of leaving the canvas blank after
// its pixel buffer is cleared by resizing.
let lastCandidates: CandidateHistogram[] = [];
let lastAcceptedTrackId: number | undefined;

const recognizer = new Recognizer();

statusLine.textContent = "Loading catalog and index...";
const initPromise = recognizer.init(INDEX_URLS, TRACKS_URL);
initPromise
  .then(() => {
    statusLine.textContent = `Ready — ${String(recognizer.catalog.length)} tracks indexed.`;
  })
  .catch((err: unknown) => {
    statusLine.textContent = `Failed to load index/catalog: ${String(err)}`;
  });

setMode("mic");
buildMicPanel();
buildPlayerPanel();
buildUploadPanel();
applyResponsiveLayout();
window.addEventListener("resize", applyResponsiveLayout);

// Renders at most once per animation frame, decoupled from the worklet's
// once-a-second postMessage cadence: if two batches arrive before a frame is
// painted, only the latest is drawn. A dropped visual frame is invisible; the
// hard constraint is that this loop never runs inside process() or blocks it.
let pendingBatch: VisualBatch | undefined;
function renderLoop(): void {
  if (pendingBatch) {
    spectrogramView.drawBatch(pendingBatch);
    pendingBatch = undefined;
  }
  requestAnimationFrame(renderLoop);
}
requestAnimationFrame(renderLoop);

function makeModeButton(label: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.textContent = label;
  btn.style.padding = "0.5rem 0.75rem";
  btn.style.background = panelBg;
  btn.style.color = text;
  btn.style.border = `1px solid ${border}`;
  btn.style.borderRadius = "6px";
  return btn;
}

function applyResponsiveLayout(): void {
  const narrow = window.innerWidth <= NARROW_BREAKPOINT_PX;
  const panelCount = narrow ? HISTOGRAM_PANELS_NARROW : HISTOGRAM_PANELS_WIDE;
  for (let i = 0; i < histogramCanvases.length; i += 1) {
    histogramCanvases[i]!.style.display = i < panelCount ? "block" : "none";
  }
  // Narrower spectrogram history at narrow widths — wider columns, fewer of
  // them on screen — rather than shrinking peak dots/text to illegibility.
  const columnPx = narrow ? 3 : 2;
  spectrogramView.resize(spectrogramCanvas.clientWidth, spectrogramCanvas.clientHeight, columnPx);
  for (let i = 0; i < histogramViews.length; i += 1) {
    const canvas = histogramCanvases[i]!;
    histogramViews[i]!.resize(canvas.clientWidth, canvas.clientHeight);
  }
  // Resizing a canvas clears its pixel buffer, so the histograms (cheap to
  // redraw from the last real match data) are redrawn immediately. The
  // spectrogram's scroll history is not reconstructed — it resumes from a
  // blank canvas on the next batch, which is an accepted limitation of a
  // scrolling view rather than something worth caching every drawn frame for.
  drawHistograms(lastCandidates, lastAcceptedTrackId);
}

function setMode(mode: Mode): void {
  recognizer.stop();
  for (const [key, panel] of Object.entries(panels) as [Mode, HTMLDivElement][]) {
    panel.style.display = key === mode ? "block" : "none";
  }
  for (const [key, btn] of Object.entries(modeButtons) as [Mode, HTMLButtonElement][]) {
    btn.style.borderColor = key === mode ? accent : border;
    btn.style.color = key === mode ? accent : text;
  }
  resultBox.innerHTML = "";
  statusLine.textContent = `${modeButtons[mode].textContent ?? mode} selected.`;
  spectrogramView.reset();
  resetStats();
  drawHistograms([], undefined);
}

modeButtons.mic.addEventListener("click", () => {
  setMode("mic");
});
modeButtons.player.addEventListener("click", () => {
  setMode("player");
});
modeButtons.upload.addEventListener("click", () => {
  setMode("upload");
});

function resetStats(): void {
  for (const value of statTiles.values()) {
    value.textContent = "—";
  }
}

function updateStats(stats: { peaksPerSecond: number; hashesGenerated: number; indexBytesFetched: number; candidateTrackCount: number }): void {
  statTiles.get("peaks/s")!.textContent = String(stats.peaksPerSecond);
  statTiles.get("hashes generated")!.textContent = String(stats.hashesGenerated);
  statTiles.get("index bytes fetched")!.textContent = `${(stats.indexBytesFetched / 1024).toFixed(1)} KB`;
  statTiles.get("candidate tracks")!.textContent = String(stats.candidateTrackCount);
}

function drawHistograms(candidates: CandidateHistogram[], acceptedTrackId: number | undefined): void {
  lastCandidates = candidates;
  lastAcceptedTrackId = acceptedTrackId;
  for (let i = 0; i < histogramViews.length; i += 1) {
    const candidate = candidates[i];
    const label = candidate ? trackLabel(candidate.trackId) : "";
    histogramViews[i]!.draw(candidate, label, candidate !== undefined && candidate.trackId === acceptedTrackId);
  }
}

function trackLabel(trackId: number): string {
  const track = recognizer.catalog.find((t) => t.trackId === trackId);
  return track ? `${track.artist} - ${track.title}` : `trackId ${String(trackId)}`;
}

function renderStatus(status: RecognizerStatus): void {
  if (status.phase === "listening") {
    statusLine.textContent = `Listening... ${status.capturedSeconds.toFixed(1)}s captured`;
    updateStats(status.stats);
    drawHistograms(status.candidates, undefined);
    return;
  }
  if (status.phase === "no-match") {
    statusLine.textContent = "No match.";
    resultBox.innerHTML = "";
    updateStats(status.stats);
    drawHistograms(status.candidates, undefined);
    return;
  }
  if (status.phase === "error") {
    statusLine.textContent = status.message;
    return;
  }
  statusLine.textContent = "Matched.";
  updateStats(status.stats);
  drawHistograms(status.candidates, status.result.trackId);
  renderResult(status.result.track, status.result.score, status.result.confidence);
}

function renderResult(track: IndexedTrack | undefined, score: number, confidence: number): void {
  resultBox.innerHTML = "";
  if (!track) {
    resultBox.textContent = `Matched trackId with no catalog entry (score=${String(score)})`;
    return;
  }

  const card = document.createElement("div");
  card.style.display = "flex";
  card.style.gap = "1rem";
  card.style.alignItems = "flex-start";

  if (track.artworkUrl100) {
    const img = document.createElement("img");
    img.src = track.artworkUrl100;
    img.width = 100;
    img.height = 100;
    img.style.borderRadius = "6px";
    card.appendChild(img);
  }

  const info = document.createElement("div");
  const title = document.createElement("div");
  title.style.fontWeight = "700";
  title.textContent = track.title;
  const artist = document.createElement("div");
  artist.textContent = track.artist;
  const conf = document.createElement("div");
  conf.style.color = dim;
  conf.textContent = `score=${String(score)} confidence=${confidence.toFixed(2)}`;
  const license = document.createElement("div");
  license.textContent = track.license;
  license.style.fontSize = "0.85rem";
  license.style.color = dim;
  info.append(title, artist, conf, license);

  if (track.trackViewUrl) {
    const link = document.createElement("a");
    link.href = track.trackViewUrl;
    link.textContent = "View on Apple Music";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.style.color = accent;
    info.appendChild(document.createElement("br"));
    info.appendChild(link);
  }

  card.appendChild(info);
  resultBox.appendChild(card);
}

// --- Microphone panel ---
function buildMicPanel(): void {
  const panel = panels.mic;
  const startBtn = makeModeButton("Start listening");
  panel.appendChild(startBtn);

  const stopBtn = makeModeButton("Stop");
  panel.appendChild(stopBtn);

  startBtn.addEventListener("click", () => {
    resultBox.innerHTML = "";
    spectrogramView.reset();
    void recognizer.startMicrophone(
      (status) => {
        renderStatus(status);
        if (recognizer.actualSampleRateHz !== undefined) {
          console.info(`AudioContext sampleRate: ${String(recognizer.actualSampleRateHz)} Hz`);
        }
      },
      (visual) => {
        pendingBatch = visual;
      },
    );
  });
  stopBtn.addEventListener("click", () => {
    recognizer.stop();
    statusLine.textContent = "Stopped.";
  });
}

// --- Built-in player panel ---
function buildPlayerPanel(): void {
  const panel = panels.player;
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.placeholder = "Search catalog by title or artist...";
  searchInput.style.width = "100%";
  searchInput.style.marginBottom = "0.5rem";
  searchInput.style.padding = "0.4rem";
  searchInput.style.background = panelBg;
  searchInput.style.color = text;
  searchInput.style.border = `1px solid ${border}`;
  searchInput.style.borderRadius = "6px";
  panel.appendChild(searchInput);

  const list = document.createElement("ul");
  list.style.listStyle = "none";
  list.style.padding = "0";
  list.style.maxHeight = "300px";
  list.style.overflowY = "auto";
  panel.appendChild(list);

  const audioEl = document.createElement("audio");
  audioEl.controls = true;
  audioEl.style.width = "100%";
  audioEl.style.marginTop = "0.5rem";
  // Required for createMediaElementSource on cross-origin audio (the iTunes
  // preview CDN): without this the element still plays audibly, but the Web
  // Audio graph downstream is CORS-tainted and silently receives all zeros —
  // the worklet would run and never see a single real sample.
  audioEl.crossOrigin = "anonymous";
  panel.appendChild(audioEl);

  const playingLabel = document.createElement("div");
  playingLabel.style.fontSize = "0.85rem";
  playingLabel.style.color = dim;
  panel.appendChild(playingLabel);

  function renderList(query: string): void {
    list.innerHTML = "";
    const q = query.trim().toLowerCase();
    const matches = recognizer.catalog
      .filter((t) => !q || t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q))
      .slice(0, 50);

    for (const track of matches) {
      const li = document.createElement("li");
      li.style.padding = "0.25rem 0";
      li.style.borderBottom = `1px solid ${border}`;

      const playable = track.source === "itunes" && track.previewUrl !== undefined;
      const btn = document.createElement("button");
      btn.textContent = playable ? "Play" : "No hosted audio";
      btn.disabled = !playable;
      btn.style.marginRight = "0.5rem";
      btn.style.background = panelBg;
      btn.style.color = playable ? text : dim;
      btn.style.border = `1px solid ${border}`;
      btn.style.borderRadius = "4px";
      btn.addEventListener("click", () => {
        if (!playable || !track.previewUrl) {
          return;
        }
        audioEl.src = track.previewUrl;
        playingLabel.textContent = `Now analyzing: ${track.artist} - ${track.title}`;
        resultBox.innerHTML = "";
        spectrogramView.reset();
        void recognizer.startPlayer(
          audioEl,
          renderStatus,
          (visual) => {
            pendingBatch = visual;
          },
        );
      });

      const label = document.createElement("span");
      label.textContent = `${track.artist} - ${track.title}${playable ? "" : "  (FMA track — no hosted preview; test via file upload instead)"}`;

      li.append(btn, label);
      list.appendChild(li);
    }
  }

  searchInput.addEventListener("input", () => {
    renderList(searchInput.value);
  });
  // Populate once the catalog has loaded (shares the single top-level init()
  // call — a second call would refetch the ~120MB index for nothing).
  initPromise
    .then(() => {
      renderList("");
    })
    .catch(() => {
      /* top-level init() call already surfaces this in statusLine */
    });
}

// --- File upload panel ---
function buildUploadPanel(): void {
  const panel = panels.upload;
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "audio/*";
  panel.appendChild(input);

  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (!file) {
      return;
    }
    resultBox.innerHTML = "";
    statusLine.textContent = `Decoding ${file.name}...`;
    recognizer
      .recognizeFile(file)
      .then(({ match, candidates }) => {
        drawHistograms(candidates, match?.trackId);
        if (!match) {
          statusLine.textContent = "No match.";
          return;
        }
        statusLine.textContent = "Matched.";
        renderResult(match.track, match.score, match.confidence);
      })
      .catch((err: unknown) => {
        statusLine.textContent = `Failed to recognize file: ${String(err)}`;
      });
  });
}
