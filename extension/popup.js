const $ = (id) => document.getElementById(id);

// Diagnostics for the popup sometimes not appearing. performance.now() counts from when Chrome
// started loading the popup, so "script started" and "loaded" show how long it took to come up.
function log(event, data = {}) {
  console.log(`[Dubtitles popup] ${event}`, data);
  chrome.runtime.sendMessage({ type: "log", source: "popup", event, data }).catch(() => {});
}

const since = () => Math.round(performance.now());
const stats = { refreshes: 0, slow: 0, overlaps: 0 };
let refreshing = false;
let steps = {};
log("script started", { ms: since() });
window.addEventListener("load", () => {
  log("loaded", { ms: since(), width: innerWidth, height: innerHeight, visibility: document.visibilityState });
});
document.addEventListener("visibilitychange", () => log("visibility changed", { ms: since(), visibility: document.visibilityState }));
window.addEventListener("pagehide", () => log("closed", { openMs: since(), ...stats }));
window.addEventListener("error", (e) => log("uncaught error", { ms: since(), error: String(e.message), at: `${e.filename}:${e.lineno}` }));
window.addEventListener("unhandledrejection", (e) => {
  log("unhandled rejection", { ms: since(), error: String(e.reason?.message || e.reason), ...steps });
});

let tab = null;
let info = null;

const LANGUAGES = {
  ar: "Arabic", zh: "Chinese", cs: "Czech", da: "Danish", nl: "Dutch", en: "English", fi: "Finnish",
  fr: "French", de: "German", el: "Greek", he: "Hebrew", hi: "Hindi", hu: "Hungarian", id: "Indonesian",
  it: "Italian", ja: "Japanese", ko: "Korean", no: "Norwegian", pl: "Polish", pt: "Portuguese",
  ro: "Romanian", ru: "Russian", es: "Spanish", sv: "Swedish", th: "Thai", tr: "Turkish",
  uk: "Ukrainian", vi: "Vietnamese",
};

for (const [code, name] of Object.entries(LANGUAGES).sort((a, b) => a[1].localeCompare(b[1]))) {
  $("language").add(new Option(name, code));
}

async function tabInfo() {
  try {
    return await chrome.tabs.sendMessage(tab.id, { type: "info" });
  } catch {
    return null;
  }
}

const START_COMMAND = "make start";

function pct(x) {
  return `${Math.round(x * 100)}%`;
}

function describe(status, info) {
  if (!info) return { tone: "muted", title: "Not available here", detail: "Dubtitles works on pages with a video. If this page has one, reload it." };
  if (!status.enabled) {
    return { tone: "muted", title: `Off for ${status.domain}`, detail: "Turn on to show subtitles on this site and record any parts that are missing." };
  }
  if (!status.tabOn) {
    return { tone: "muted", title: "Paused in this tab", detail: `Dubtitles is on for ${status.domain} but does nothing in this tab.` };
  }
  if (!info.hasVideo) return { tone: "muted", title: "No video on this page" };
  if (!status.server && status.companionSeen) {
    return {
      tone: "amber",
      title: "Run the companion app",
      detail: info.cues
        ? "It isn't running, so only imported subtitles are shown and nothing is recorded. Start it in the dubtitles folder:"
        : "It isn't running, so your saved subtitles can't be shown and nothing is recorded. Start it in the dubtitles folder:",
      command: START_COMMAND,
    };
  }
  if (!status.server) {
    if (info.cues) {
      return { tone: "green", title: "Showing imported subtitles", detail: "Recording needs the Dubtitles companion, which runs on a Mac." };
    }
    return {
      tone: "muted",
      title: "No subtitles for this episode",
      detail: "Recording needs the Dubtitles companion, which runs on a Mac. Start it in the dubtitles folder, or import subtitles in the library.",
      command: START_COMMAND,
    };
  }

  if (info.waitingForPosition) {
    return {
      tone: "amber",
      title: "Finding the place in the episode",
      detail: "Move the mouse over the video so the player shows its progress bar. Subtitles appear once Dubtitles has read it.",
    };
  }

  const active = info.jobs.filter((j) => j.state !== "error");
  const failed = info.jobs.length - active.length;

  if (status.recordingHere) {
    return { tone: "red", title: "Recording", detail: "Subtitles for this part appear after it's transcribed.", cls: "pulse" };
  }
  if (status.needsClick) return { tone: "amber", title: "Starting recording…", cls: "pulse" };
  if (status.recordingElsewhere && info.wants) {
    return { tone: "amber", title: "Recording in another tab", detail: "Only one tab can be recorded at a time." };
  }
  if (active.length) {
    const job = active.find((j) => j.state === "processing") || active[0];
    const stage = job.state !== "processing" ? "Waiting" : job.stage === "separating" ? "Separating voices" : "Transcribing speech";
    const progress = job.state === "processing" ? ` · ${pct(job.progress || 0)}` : "";
    const extra = active.length > 1 ? ` · ${active.length} parts queued` : "";
    return {
      tone: "blue",
      title: "Transcribing",
      detail: `${stage}${progress}${extra}.${info.cues ? " Subtitles so far are shown." : ""}`,
      cls: "spin",
    };
  }
  if (info.cues && info.imported) {
    return { tone: "green", title: "Showing imported subtitles", detail: "Imported from another device." };
  }
  if (info.cues && info.transcribed >= 0.99) {
    const name = LANGUAGES[status.language] || status.language;
    return { tone: "green", title: "Showing subtitles", detail: `Transcribed from the ${name} audio.` };
  }
  if (info.cues) {
    return { tone: "green", title: "Showing subtitles", detail: "Missing parts are recorded when they play." };
  }
  if (failed) {
    return { tone: "red", title: "Transcription failed", detail: "That part is recorded again when it plays." };
  }
  return { tone: "muted", title: "No subtitles yet", detail: "Press play. Dubtitles records the episode as you watch." };
}

function renderCoverage(status, info) {
  const show = status.enabled && status.tabOn && (status.server || info?.imported) && info?.duration && (info.known > 0 || info.recording);
  $("coverage").hidden = !show;
  if (!show) return;
  const done = info.transcribed;
  const pending = Math.max(0, info.known - done);
  $("bar-done").style.width = pct(done);
  $("bar-pending").style.width = pct(pending);
  const parts = [`${pct(done)} transcribed`];
  if (pending >= 0.005) parts.push(`${pct(pending)} recorded, not transcribed yet`);
  $("coverage-text").textContent = parts.join(" · ");
}

// Errors still reach the unhandledrejection listener above, so behavior is unchanged.
async function timedRefresh() {
  if (refreshing) stats.overlaps++;
  refreshing = true;
  const started = performance.now();
  try {
    await refresh();
  } finally {
    refreshing = false;
    const ms = Math.round(performance.now() - started);
    stats.refreshes++;
    if (stats.refreshes === 1) log("first refresh done", { ms, at: since(), hasInfo: !!info, ...steps });
    else if (ms > 1500) {
      stats.slow++;
      log("slow refresh", { ms, ...steps });
    }
  }
}

async function refresh() {
  steps = { step: "tab info" };
  let t = performance.now();
  info = await tabInfo();
  steps = { step: "status", tabInfoMs: Math.round(performance.now() - t) };
  t = performance.now();
  const status = await chrome.runtime.sendMessage({ type: "status", tabId: tab.id, domain: info?.domain });
  steps = { step: "render", tabInfoMs: steps.tabInfoMs, statusMs: Math.round(performance.now() - t), hasStatus: !!status };
  if (status.needsClick) chrome.runtime.sendMessage({ type: "popup-opened", tabId: tab.id });

  $("enabled").checked = status.enabled;
  $("tab-row").hidden = !status.enabled || !info?.domain;
  $("tab-on").checked = status.tabOn;
  $("enabled").disabled = !info?.domain;
  $("site").textContent = info?.domain ? `${status.enabled ? "On" : "Off"} for ${info.domain}` : "";
  $("site").classList.toggle("on", status.enabled);
  $("sound").checked = status.sound;
  if (document.activeElement !== $("language")) $("language").value = status.language;
  $("title").textContent = info?.hasVideo ? info.title : "";

  const view = describe(status, info);
  $("status").className = `status tone-${view.tone} ${view.cls || ""}`;
  $("status-title").textContent = view.title;
  $("status-detail").textContent = view.detail || "";
  $("status-command").hidden = !view.command;
  $("status-command").textContent = view.command || "";
  renderCoverage(status, info);

  $("delete").disabled = !info?.hasData;
}

$("enabled").addEventListener("change", async (e) => {
  if (!info?.domain) return;
  await chrome.runtime.sendMessage({ type: "set-enabled", domain: info.domain, enabled: e.target.checked });
  refresh();
});

$("tab-on").addEventListener("change", async (e) => {
  await chrome.runtime.sendMessage({ type: "set-tab", tabId: tab.id, on: e.target.checked });
  refresh();
});

$("sound").addEventListener("change", (e) => chrome.runtime.sendMessage({ type: "set-sound", sound: e.target.checked }));
$("language").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ language: e.target.value });
  refresh();
});

$("library").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("library.html") });
  window.close();
});

$("delete").addEventListener("click", () => {
  $("confirm").hidden = false;
  $("cancel").focus();
});

$("cancel").addEventListener("click", () => {
  $("confirm").hidden = true;
});

$("confirm-delete").addEventListener("click", async () => {
  $("confirm").hidden = true;
  if (info?.key) await chrome.runtime.sendMessage({ type: "delete", key: info.key, language: info.language, tabId: tab.id });
  refresh();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("confirm").hidden) {
    e.preventDefault();
    $("confirm").hidden = true;
  }
});

(async () => {
  steps = { step: "tab query" };
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  log("tab found", { ms: since(), tabId: tab?.id });
  chrome.runtime.sendMessage({ type: "popup-opened", tabId: tab.id });
  await timedRefresh();
  setInterval(timedRefresh, 1000);
})();
