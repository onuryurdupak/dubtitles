const SERVER = "http://127.0.0.1:8765";
const IMPORTED = "imp:";
const ICON_ON = "#1f9d55";
const ICON_OFF = "#8a8f98";

async function api(path, options = {}) {
  const res = await fetch(SERVER + path, options);
  if (!res.ok) throw new Error(`Companion error ${res.status}`);
  return res.json();
}

async function serverUp() {
  let up = false;
  try {
    up = (await api("/health")).ok === true;
  } catch {}
  if (up) await rememberCompanion();
  return up;
}

// True once the companion has answered in this browser, so devices that only
// use imported subtitles aren't told to start a companion they can't run.
let companionSeen = null;

async function rememberCompanion() {
  if (companionSeen) return;
  companionSeen = true;
  await chrome.storage.local.set({ companionSeen: true });
}

async function seenCompanion() {
  if (companionSeen === null) ({ companionSeen } = await chrome.storage.local.get({ companionSeen: false }));
  return companionSeen;
}

async function settings() {
  return chrome.storage.local.get({ sites: {}, sound: true, language: "de" });
}

async function siteEnabled(domain) {
  const { sites } = await settings();
  return !!domain && sites[domain] === true;
}

async function session() {
  return chrome.storage.session.get({ capture: null, needsClick: [], tabSites: {}, tabOff: [] });
}

async function activeIn(tabId, domain) {
  const { tabOff } = await session();
  return (await siteEnabled(domain)) && !tabOff.includes(tabId);
}

async function saveSession(changes) {
  await chrome.storage.session.set(changes);
  await updateBadges();
}

const iconCache = {};

function iconImage(color) {
  if (iconCache[color]) return iconCache[color];
  const images = {};
  for (const size of [16, 32]) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    const r = size * 0.22;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(0, 0, size, size, r);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `bold ${Math.round(size * 0.68)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("D", size / 2, size / 2 + size * 0.04);
    images[size] = ctx.getImageData(0, 0, size, size);
  }
  iconCache[color] = images;
  return images;
}

async function paintIcon(tabId, on) {
  await chrome.action.setIcon({ tabId, imageData: iconImage(on ? ICON_ON : ICON_OFF) }).catch(() => {});
}

async function paintAllIcons() {
  const { tabSites, tabOff } = await session();
  const { sites } = await settings();
  for (const [tabId, domain] of Object.entries(tabSites)) {
    await paintIcon(Number(tabId), sites[domain] === true && !tabOff.includes(Number(tabId)));
  }
}

async function updateBadges() {
  const { capture, needsClick } = await session();
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    let text = "";
    let color = "#c62828";
    if (capture?.tabId === tab.id && capture.segmentKey) text = "REC";
    else if (needsClick.includes(tab.id)) {
      text = "!";
      color = "#b26a00";
    }
    chrome.action.setBadgeText({ tabId: tab.id, text }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color }).catch(() => {});
  }
}

function tellOffscreen(message) {
  return chrome.runtime.sendMessage({ target: "offscreen", ...message }).catch(() => null);
}

function tellTab(tabId, message) {
  chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

async function tellAllTabs(message) {
  for (const tab of await chrome.tabs.query({})) tellTab(tab.id, message);
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Record the tab's audio for transcription",
  });
}

async function closeOffscreen() {
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
}

async function startCapture(tabId, domain) {
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreen();
  const { sound } = await settings();
  const reply = await tellOffscreen({ type: "capture-start", streamId, sound, tabId });
  if (!reply?.ok) throw new Error(reply?.error || "Could not capture the tab's audio.");
  const { needsClick } = await session();
  await saveSession({ capture: { tabId, domain, segmentKey: null }, needsClick: needsClick.filter((id) => id !== tabId) });
  await applySound();
}

async function applySound() {
  const { capture } = await session();
  if (!capture) return;
  const { sound } = await settings();
  await tellOffscreen({ type: "sound", sound });
}

async function stopCapture(reason) {
  const { capture } = await session();
  if (!capture) return;
  await saveSession({ capture: null });
  await tellOffscreen({ type: "capture-stop", reason });
}

async function setTab({ tabId, on }) {
  const { capture, needsClick, tabOff } = await session();
  const rest = tabOff.filter((id) => id !== tabId);
  await saveSession({ tabOff: on ? rest : [...rest, tabId], needsClick: on ? needsClick : needsClick.filter((id) => id !== tabId) });
  if (!on && capture?.tabId === tabId) await stopCapture("turned off for this tab");
  const { tabSites } = await session();
  await paintIcon(tabId, on && (await siteEnabled(tabSites[tabId])));
  tellTab(tabId, { type: "tab-override", off: !on });
  return { ok: true };
}

async function offscreenIdle() {
  const { capture } = await session();
  if (!capture) await closeOffscreen();
  return { ok: true };
}

async function hello({ domain }, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null) return { ok: false };
  const { tabSites, tabOff } = await session();
  if (tabSites[tabId] !== domain) await chrome.storage.session.set({ tabSites: { ...tabSites, [tabId]: domain } });
  await paintIcon(tabId, await activeIn(tabId, domain));
  return { ok: true, tabOff: tabOff.includes(tabId) };
}

async function want(message, sender) {
  const tabId = sender.tab?.id;
  let { capture, needsClick, tabOff } = await session();
  if (!(await siteEnabled(message.domain))) return { recording: false, status: "off" };
  if (tabOff.includes(tabId)) return { recording: false, status: "tab-off" };

  if (!message.want) {
    if (capture?.tabId === tabId && capture.segmentKey) {
      await tellOffscreen({ type: "segment-end", reason: message.reason || "" });
      await saveSession({ capture: { ...capture, segmentKey: null } });
      await applySound();
    }
    if (needsClick.includes(tabId)) await saveSession({ needsClick: needsClick.filter((id) => id !== tabId) });
    return { recording: false, status: "idle" };
  }

  if (capture && capture.tabId !== tabId) return { recording: false, status: "other-tab" };
  if (!capture) {
    if (!(await serverUp())) return { recording: false, status: "offline" };
    try {
      await startCapture(tabId, message.domain);
    } catch {
      if (!needsClick.includes(tabId)) await saveSession({ needsClick: [...needsClick, tabId] });
      return { recording: false, status: "needs-click" };
    }
    ({ capture } = await session());
  }
  const segmentKey = `${message.key}|${message.language}`;
  if (capture.segmentKey !== segmentKey) {
    const meta = {
      key: message.key,
      language: message.language,
      title: message.title,
      url: message.url,
      duration: message.duration,
    };
    await tellOffscreen({ type: "segment-start", meta });
    await saveSession({ capture: { ...capture, segmentKey } });
    await applySound();
  }
  return { recording: true, status: "recording" };
}

async function popupOpened({ tabId }) {
  const { capture, needsClick, tabSites } = await session();
  const domain = tabSites[tabId];
  if (!capture && needsClick.includes(tabId) && (await activeIn(tabId, domain))) {
    try {
      await startCapture(tabId, domain);
      tellTab(tabId, { type: "reevaluate" });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return { ok: true };
}

async function setEnabled({ domain, enabled }) {
  if (!domain) return { ok: false };
  const { sites } = await settings();
  await chrome.storage.local.set({ sites: { ...sites, [domain]: enabled } });
  if (!enabled) {
    const { capture, needsClick, tabSites } = await session();
    if (capture?.domain === domain) await stopCapture("turned off for this site");
    await saveSession({ needsClick: needsClick.filter((id) => tabSites[id] !== domain) });
  }
  await paintAllIcons();
  return { ok: true };
}

async function setSound({ sound }) {
  await chrome.storage.local.set({ sound });
  await applySound();
  return { ok: true };
}

async function status({ tabId, domain }) {
  const { capture, needsClick, tabOff } = await session();
  const { sound, language } = await settings();
  return {
    server: await serverUp(),
    companionSeen: await seenCompanion(),
    enabled: await siteEnabled(domain),
    tabOn: !tabOff.includes(tabId),
    domain,
    sound,
    language,
    recordingHere: capture?.tabId === tabId && !!capture.segmentKey,
    recordingElsewhere: !!capture && capture.tabId !== tabId && !!capture.segmentKey,
    needsClick: needsClick.includes(tabId),
  };
}

function episodeQuery(key, language) {
  return `/episode?key=${encodeURIComponent(key)}&lang=${encodeURIComponent(language)}`;
}

function importedId(key, language) {
  return `${IMPORTED}${key}|${language}`;
}

async function importedEpisode(key, language) {
  const id = importedId(key, language);
  return (await chrome.storage.local.get(id))[id] || null;
}

async function allImported() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([id]) => id.startsWith(IMPORTED)).map(([, ep]) => ep);
}

async function episode({ key, language }) {
  let res = null;
  try {
    res = await api(episodeQuery(key, language));
  } catch {}
  const imported = await importedEpisode(key, language);
  if (res && (res.cues?.length || res.jobs?.length || !imported)) return res;
  if (imported) {
    return {
      key,
      language,
      coverage: imported.coverage || [],
      pendingCoverage: [],
      cues: imported.cues || [],
      details: imported.details || {},
      jobs: [],
      imported: true,
      offline: !res,
    };
  }
  return { offline: true };
}

async function deleteEpisode({ key, language }) {
  try {
    await api(episodeQuery(key, language), { method: "DELETE" });
  } catch {}
  await chrome.storage.local.remove(importedId(key, language));
  await tellAllTabs({ type: "episode-deleted", key, language });
  return { ok: true };
}

async function saveDetails({ key, details }) {
  try {
    await api("/details", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, details }),
    });
  } catch {}
  return { ok: true };
}

// Same as playable_span in the companion: the range the player reported (from its progress bar
// if it has one), else the whole video, and never ending before the furthest point recorded.
function playableSpan(ep) {
  const { playStart, playEnd } = ep.details || {};
  const reach = Math.max(0, ...(ep.coverage || []).map(([, b]) => b));
  if (Number.isFinite(playStart) && Number.isFinite(playEnd) && playEnd - playStart >= 60) return [playStart, Math.max(playEnd, reach)];
  if (ep.duration) return [0, Math.max(ep.duration, reach)];
  return reach >= 60 ? [0, reach] : null;
}

function coveredSeconds(coverage, span) {
  return (coverage || []).reduce((sum, [a, b]) => sum + (span ? Math.max(0, Math.min(b, span[1]) - Math.max(a, span[0])) : b - a), 0);
}

async function library() {
  let local = [];
  let server = true;
  try {
    local = await api("/library");
    await rememberCompanion();
  } catch {
    server = false;
  }
  const seen = new Set(local.map((e) => `${e.key}|${e.language}`));
  const entries = local.map((e) => ({ ...e, source: "mac" }));
  for (const ep of await allImported()) {
    if (seen.has(`${ep.key}|${ep.language}`)) continue;
    const span = playableSpan(ep);
    entries.push({
      key: ep.key,
      language: ep.language,
      title: ep.title || "",
      duration: span ? span[1] - span[0] : null,
      covered: coveredSeconds(ep.coverage, span),
      lines: (ep.cues || []).length,
      updated: (ep.importedAt || 0) / 1000,
      details: ep.details || {},
      source: "imported",
    });
  }
  return { server, companionSeen: await seenCompanion(), entries };
}

async function exportAll() {
  let episodes = [];
  try {
    episodes = await api("/export");
  } catch {}
  const seen = new Set(episodes.map((e) => `${e.key}|${e.language}`));
  for (const ep of await allImported()) {
    if (seen.has(`${ep.key}|${ep.language}`)) continue;
    const { importedAt, ...rest } = ep;
    episodes.push(rest);
  }
  return { episodes };
}

const EPISODE_KEY = /^[a-z0-9.-]+\.[a-z]{2,}(:\d{1,5})?(\/[^\s@\\]*)?$/i;

function validEpisode(ep) {
  return ep && typeof ep.key === "string" && EPISODE_KEY.test(ep.key) && ep.key.length < 2000
    && typeof ep.language === "string" && /^[a-z]{2,3}$/.test(ep.language) && Array.isArray(ep.cues)
    && ep.cues.every((c) => typeof c.start === "number" && typeof c.end === "number" && typeof c.text === "string");
}

function cleanDetails(details) {
  const out = {};
  if (!details || typeof details !== "object") return out;
  for (const field of ["show", "episodeTitle", "pageTitle", "playEndFrom"]) {
    if (typeof details[field] === "string") out[field] = details[field].slice(0, 300);
  }
  for (const field of ["season", "episode"]) {
    if (Number.isInteger(details[field]) && details[field] >= 0 && details[field] < 1000) out[field] = details[field];
  }
  for (const field of ["playStart", "playEnd"]) {
    if (Number.isFinite(details[field]) && details[field] >= 0 && details[field] < 100000) out[field] = details[field];
  }
  return out;
}

async function importEpisodes({ episodes }) {
  if (!Array.isArray(episodes)) throw new Error("This file has no episodes in it.");
  let added = 0;
  let replaced = 0;
  let skipped = 0;
  const batch = {};
  const existing = await chrome.storage.local.get(null);
  for (const ep of episodes) {
    if (!validEpisode(ep)) {
      skipped++;
      continue;
    }
    const id = importedId(ep.key, ep.language);
    if (existing[id]) replaced++;
    else added++;
    batch[id] = {
      key: ep.key,
      language: ep.language,
      title: ep.title || "",
      duration: ep.duration ?? null,
      coverage: Array.isArray(ep.coverage) ? ep.coverage : [],
      cues: ep.cues,
      details: cleanDetails(ep.details),
      importedAt: Date.now(),
    };
  }
  await chrome.storage.local.set(batch);
  await tellAllTabs({ type: "episode-deleted" });
  return { ok: true, added, replaced, skipped };
}

async function captureLost() {
  await stopCapture("Chrome ended the tab's audio capture");
  return { ok: true };
}

const handlers = {
  hello,
  want,
  "popup-opened": popupOpened,
  "set-enabled": setEnabled,
  "set-sound": setSound,
  status,
  episode,
  delete: deleteEpisode,
  "capture-lost": captureLost,
  "offscreen-idle": offscreenIdle,
  "set-tab": setTab,
  details: saveDetails,
  library,
  export: exportAll,
  import: importEpisodes,
};

const PARALLEL = new Set(["hello", "episode", "status", "details", "library", "export"]);
const PAGE_ONLY = new Set([
  "popup-opened", "set-enabled", "set-sound", "set-tab", "status", "delete", "library", "export", "import",
  "capture-lost", "offscreen-idle",
]);
let queue = Promise.resolve();

function fromExtensionPage(sender) {
  return !sender.tab || (sender.url || "").startsWith(chrome.runtime.getURL(""));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === "offscreen" || message.type === "timeline") return false;
  const handler = handlers[message.type];
  if (!handler || (PAGE_ONLY.has(message.type) && !fromExtensionPage(sender))) return false;
  const run = () => handler(message, sender);
  const result = PARALLEL.has(message.type) ? run() : (queue = queue.then(run, run));
  result.then(sendResponse).catch((err) => sendResponse({ ok: false, error: err.message }));
  return true;
});

chrome.action.setIcon({ imageData: iconImage(ICON_OFF) }).catch(() => {});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete") updateBadges();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { capture, needsClick, tabSites, tabOff } = await session();
  if (capture?.tabId === tabId) await stopCapture("tab closed");
  const { [tabId]: gone, ...rest } = tabSites;
  await saveSession({ needsClick: needsClick.filter((id) => id !== tabId), tabSites: rest, tabOff: tabOff.filter((id) => id !== tabId) });
});
