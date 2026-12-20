const SERVER = "http://127.0.0.1:8765";
const MIME = "audio/webm;codecs=opus";
const MIN_SEGMENT_MS = 3000;
const PIECE_MS = 60000;
const OVERLAP_MS = 10000;
// A recording made while the page still looks for its episode under another address has no settled
// key yet (meta.provisional). Its pieces wait this long at most for the key before uploading anyway.
const SETTLE_LIMIT_MS = 120000;

let capture = null;
// Finished pieces waiting for their key to be settled: { segment, resolve, timer }.
const unsettled = new Set();

function log(event, data = {}) {
  console.log(`[Dubtitles offscreen] ${event}`, data);
  chrome.runtime.sendMessage({ type: "log", source: "offscreen", event, data }).catch(() => {});
}

// This document runs on the same main thread as the popup. If that thread is blocked, the
// popup can't appear either, so the log notes every stall of more than a second.
const LAG_CHECK_MS = 1000;
let lastTick = performance.now();
setInterval(() => {
  const now = performance.now();
  const lag = now - lastTick - LAG_CHECK_MS;
  if (lag > 1000) log("main thread blocked", { ms: Math.round(lag), recording: !!capture?.segment, visibility: document.visibilityState });
  lastTick = now;
}, LAG_CHECK_MS);
window.addEventListener("error", (e) => log("uncaught error", { error: String(e.message), at: `${e.filename}:${e.lineno}` }));
window.addEventListener("unhandledrejection", (e) => log("unhandled rejection", { error: String(e.reason?.message || e.reason) }));
log("started");

function keepAwake(seconds) {
  return fetch(SERVER + "/keepawake", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seconds }),
  }).catch(() => {});
}

function applyGain() {
  if (!capture) return;
  capture.gain.gain.value = capture.segment && !capture.sound ? 0 : 1;
}

async function startCapture(streamId, sound, tabId) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
    video: false,
  });
  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  const source = ctx.createMediaStreamSource(stream);
  const gain = ctx.createGain();
  source.connect(gain).connect(ctx.destination);
  capture = { stream, ctx, gain, sound, tabId, segment: null, uploads: [], lastPlaying: 0 };
  stream.getAudioTracks()[0].addEventListener("ended", () => chrome.runtime.sendMessage({ type: "capture-lost" }));
  capture.heartbeat = setInterval(() => {
    if (capture?.segment && Date.now() - capture.lastPlaying < 120000) keepAwake(180);
  }, 60000);
  capture.rotation = setInterval(rotate, 1000);
  applyGain();
}

function newSegment(meta) {
  const recorder = new MediaRecorder(capture.stream, { mimeType: MIME, audioBitsPerSecond: 128000 });
  const now = Date.now();
  const segment = { recorder, meta, chunks: [], samples: [], recStart: now };
  recorder.ondataavailable = (e) => e.data.size && segment.chunks.push(e.data);
  recorder.start(10000);
  return segment;
}

function startSegment(meta) {
  if (capture.segment?.meta.key === meta.key && capture.segment.meta.language === meta.language) return;
  if (capture.segment) endSegment(`switched to ${meta.key}`);
  capture.segment = newSegment(meta);
  capture.lastPlaying = Date.now();
  keepAwake(180);
  applyGain();
}

function finishSegment(segment) {
  segment.recEnd = Date.now();
  const done = new Promise((resolve) => {
    segment.recorder.onstop = resolve;
    segment.recorder.stop();
  }).then(() => whenSettled(segment)).then(() => {
    const played = segment.samples.some((s) => s.p);
    if (segment.meta.discard || !played || segment.recEnd - segment.recStart < MIN_SEGMENT_MS) return null;
    return uploadWithRetry(segment);
  }).catch((err) => {
    console.error("Dubtitles upload failed:", err);
    log("upload failed", { key: segment.meta.key, error: err.message });
  });
  capture.uploads.push(done);
}

function whenSettled(segment) {
  if (!segment.meta.provisional) return Promise.resolve();
  return new Promise((resolve) => {
    const entry = { segment, resolve };
    entry.timer = setTimeout(() => {
      unsettled.delete(entry);
      log("episode key not settled, uploading anyway", { key: segment.meta.key });
      resolve();
    }, SETTLE_LIMIT_MS);
    unsettled.add(entry);
  });
}

// The page has settled where a provisional recording belongs: under the episode found at another
// address (to), under its own address (to === from), or nowhere (to is null) when the episode found
// already has that part. Pieces share their meta with the pieces rotated from them, so changing a
// meta moves all of them.
function settleKey({ from, to, language }) {
  const metas = new Set();
  for (const segment of [capture?.segment, capture?.closing, ...[...unsettled].map((e) => e.segment)]) {
    if (segment && segment.meta.key === from && segment.meta.language === language) metas.add(segment.meta);
  }
  for (const meta of metas) {
    meta.provisional = false;
    if (to) meta.key = to;
    else meta.discard = true;
  }
  if (!to && capture?.segment && metas.has(capture.segment.meta)) endSegment("the episode found under another address already has this part");
  for (const entry of [...unsettled]) {
    if (entry.segment.meta.provisional) continue;
    clearTimeout(entry.timer);
    unsettled.delete(entry);
    entry.resolve();
  }
  log("episode key settled", { from, to: to || "dropped", recordings: metas.size });
}

function finishClosing() {
  const closing = capture?.closing;
  if (!closing) return;
  clearTimeout(capture.closingTimer);
  capture.closing = null;
  finishSegment(closing);
}

// The reason is logged by the companion, so a recording that ends early can be explained.
function endSegment(reason) {
  const segment = capture?.segment;
  if (!segment) return;
  capture.segment = null;
  segment.stopReason = reason || "";
  applyGain();
  finishSegment(segment);
}

function rotate() {
  const current = capture?.segment;
  if (!current || capture.closing || Date.now() - current.recStart < PIECE_MS) return;
  const next = newSegment(current.meta);
  next.samples.push(...current.samples.slice(-1));
  capture.segment = next;
  capture.closing = current;
  capture.closingTimer = setTimeout(finishClosing, OVERLAP_MS);
}

async function stopCapture(reason) {
  if (!capture) return;
  const current = capture;
  finishClosing();
  endSegment(reason || "recording ended");
  clearInterval(current.heartbeat);
  clearInterval(current.rotation);
  current.stream.getTracks().forEach((t) => t.stop());
  current.ctx.close();
  capture = null;
  keepAwake(0);
  Promise.all(current.uploads).then(() => chrome.runtime.sendMessage({ type: "offscreen-idle" }));
}

async function upload(segment) {
  // A retry sends the audio to the job created earlier. A new job each time would leave the
  // earlier one behind without audio, and the companion would count that part as still waiting.
  if (!segment.jobId) {
    const { provisional, discard, ...meta } = segment.meta;
    const body = {
      ...meta,
      samples: segment.samples,
      recStart: segment.recStart,
      recEnd: segment.recEnd,
      stopReason: segment.stopReason || "",
      mime: MIME,
    };
    const created = await fetch(SERVER + "/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!created.ok) throw new Error(`create failed: ${created.status}`);
    segment.jobId = (await created.json()).id;
  }
  const audio = new Blob(segment.chunks, { type: MIME });
  const put = await fetch(`${SERVER}/jobs/${segment.jobId}/audio`, { method: "PUT", body: audio });
  if (put.status === 404) segment.jobId = null;
  if (!put.ok) throw new Error(`audio upload failed: ${put.status}`);
  return segment.jobId;
}

async function uploadWithRetry(segment) {
  let lastError = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await upload(segment);
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 15000));
    }
  }
  throw lastError;
}

const actions = {
  "capture-start": (m) => startCapture(m.streamId, m.sound, m.tabId),
  "capture-stop": (m) => stopCapture(m.reason),
  "segment-start": (m) => capture && startSegment(m.meta),
  "segment-end": (m) => endSegment(m.reason),
  "settle-key": (m) => settleKey(m),
  sound: (m) => {
    if (!capture) return;
    capture.sound = m.sound;
    applyGain();
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "timeline") {
    if (!capture || sender.tab?.id !== capture.tabId) return false;
    for (const segment of [capture.segment, capture.closing]) {
      if (segment && message.sample.k === segment.meta.key && message.sample.l === segment.meta.language) {
        segment.samples.push(message.sample);
        // The player often reports the episode's length only after recording has started.
        const d = message.sample.d;
        if (Number.isFinite(d) && d > 0) segment.meta.duration = d;
        if (message.sample.p) capture.lastPlaying = Date.now();
      }
    }
    return false;
  }
  if (message.target !== "offscreen" || !actions[message.type]) return false;
  Promise.resolve(actions[message.type](message))
    .then(() => sendResponse({ ok: true }))
    .catch((err) => {
      log(`${message.type} failed`, { error: err.message });
      sendResponse({ ok: false, error: err.message });
    });
  return true;
});
