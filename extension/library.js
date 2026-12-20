const COMPLETE = 0.99;

const PLATFORMS = [
  [/netflix\./, "Netflix"],
  [/disneyplus\./, "Disney+"],
  [/youtube\./, "YouTube"],
  [/primevideo\.|amazon\./, "Prime Video"],
  [/(^|\.)max\.com|hbomax\./, "Max"],
  [/tv\.apple\./, "Apple TV+"],
  [/hulu\./, "Hulu"],
  [/paramountplus\./, "Paramount+"],
  [/crunchyroll\./, "Crunchyroll"],
];
const PLATFORM_SUFFIX = /\s*[|\-–—]\s*(Disney\+|YouTube|Netflix|Prime Video|Amazon\.\w+|Max|HBO Max|Hulu|Apple TV\+?|Paramount\+|Crunchyroll|Joyn|RTL\+)\s*$/i;

const EPISODE_KEY = /^[a-z0-9.-]+\.[a-z]{2,}(:\d{1,5})?(\/[^\s@\\]*)?$/i;
const $ = (id) => document.getElementById(id);
let shows = [];
let serverUp = true;
let companionSeen = false;
let retry = null;
const opened = new Set();
let pendingDelete = null;

function platformOf(key) {
  const host = key.split("/")[0];
  const match = PLATFORMS.find(([pattern]) => pattern.test(host));
  return match ? match[1] : host.replace(/^www\./, "");
}

function cleanTitle(text) {
  return (text || "").replace(/^\(\d+\)\s*/, "").replace(PLATFORM_SUFFIX, "").replace(/^(Watch|Ansehen:?)\s+/i, "").trim();
}

function normalize(text) {
  return (text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function ranges(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const out = [];
  for (const n of sorted) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(", ");
}

function build(entries) {
  const episodes = new Map();
  for (const e of entries) {
    const d = e.details || {};
    if (!episodes.has(e.key)) {
      episodes.set(e.key, {
        key: e.key,
        platform: platformOf(e.key),
        show: d.show || cleanTitle(d.pageTitle || e.title) || e.key,
        season: d.season ?? null,
        episode: d.episode ?? null,
        title: d.episodeTitle || "",
        pageTitle: cleanTitle(d.pageTitle || e.title),
        languages: [],
        updated: 0,
      });
    }
    const ep = episodes.get(e.key);
    const fraction = e.duration ? Math.min(1, e.covered / e.duration) : null;
    ep.languages.push({ code: e.language, fraction, lines: e.lines, imported: e.source === "imported", onMac: e.source === "mac" });
    ep.updated = Math.max(ep.updated, e.updated);
  }

  const grouped = new Map();
  for (const ep of episodes.values()) {
    const id = ep.platform + "|" + normalize(ep.show);
    if (!grouped.has(id)) grouped.set(id, { id, name: ep.show, platform: ep.platform, episodes: [], updated: 0 });
    const show = grouped.get(id);
    show.episodes.push(ep);
    show.updated = Math.max(show.updated, ep.updated);
  }

  for (const show of grouped.values()) {
    show.episodes.sort((a, b) =>
      (a.season ?? 1e9) - (b.season ?? 1e9) || (a.episode ?? 1e9) - (b.episode ?? 1e9) || a.pageTitle.localeCompare(b.pageTitle));
    show.languages = [...new Set(show.episodes.flatMap((ep) => ep.languages.map((l) => l.code)))].sort();
    show.search = normalize([show.name, show.platform, ...show.episodes.map((ep) => ep.title + " " + ep.pageTitle)].join(" "));
  }
  return [...grouped.values()].sort((a, b) => b.updated - a.updated);
}

function summary(show) {
  const bySeason = new Map();
  let other = 0;
  for (const ep of show.episodes) {
    if (ep.season != null && ep.episode != null) {
      if (!bySeason.has(ep.season)) bySeason.set(ep.season, []);
      bySeason.get(ep.season).push(ep.episode);
    } else other++;
  }
  const parts = [...bySeason.keys()].sort((a, b) => a - b).map((s) => `S${s}  E${ranges(bySeason.get(s))}`);
  if (other) parts.push(`${other} ${other === 1 ? "video" : "videos"}${bySeason.size ? " without episode number" : ""}`);
  return parts;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderShow(show) {
  const card = el("article", "show");
  if (opened.has(show.id)) card.setAttribute("open", "");
  const head = el("button", "show-head");
  head.type = "button";
  head.setAttribute("aria-expanded", String(opened.has(show.id)));
  head.append(el("span", "show-name", show.name), el("span", "chevron", "›"));
  const meta = el("span", "show-meta");
  meta.append(el("span", "platform", show.platform));
  for (const code of show.languages) meta.append(el("span", "lang", code.toUpperCase()));
  for (const part of summary(show)) meta.append(el("span", "range", part));
  head.append(meta);
  head.addEventListener("click", () => {
    const open = card.toggleAttribute("open");
    head.setAttribute("aria-expanded", String(open));
    if (open) opened.add(show.id);
    else opened.delete(show.id);
  });

  const list = el("div", "episodes");
  for (const ep of show.episodes) {
    const row = el("div", "episode");
    const code = ep.season != null && ep.episode != null ? `S${ep.season} E${ep.episode}` : "—";
    const page = normalize(ep.pageTitle) !== normalize(show.name) ? ep.pageTitle : "";
    const name = ep.title || page;
    row.append(el("span", "ep-code", code), el("span", name ? "ep-title" : "ep-title muted", name || "Untitled episode"));
    if (EPISODE_KEY.test(ep.key)) {
      const link = el("a", "open", "Open");
      link.href = "https://" + ep.key;
      link.title = "https://" + ep.key;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      row.append(link);
    } else row.append(el("span"));
    const langs = el("div", "ep-langs");
    for (const l of ep.languages) {
      const item = el("span", "ep-lang");
      const state = l.fraction == null ? "" : l.fraction >= COMPLETE ? "complete" : "partial";
      const coverage = l.fraction == null ? "" : ` ${Math.round(l.fraction * 100)}%`;
      item.append(el("span", state, `${l.code.toUpperCase()}${coverage} · ${l.lines} lines${l.imported ? " · imported" : ""}`));
      const view = el("a", "action", "View");
      view.href = `transcript.html?key=${encodeURIComponent(ep.key)}&lang=${encodeURIComponent(l.code)}`;
      const del = el("button", "action danger-link", "Delete");
      del.type = "button";
      del.addEventListener("click", () => askDelete(ep, l.code, show.name));
      item.append(view);
      // Only subtitles saved on this Mac have a file; imported ones live in the browser's storage.
      if (l.onMac) item.append(revealButton(ep.key, l.code));
      item.append(del);
      langs.append(item);
    }
    row.append(langs);
    list.append(row);
  }
  card.append(head, list);
  return card;
}

function revealButton(key, language) {
  const label = "Show in Finder";
  const button = el("button", "action", label);
  button.type = "button";
  button.title = "Show this episode's .srt file in Finder";
  button.addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "reveal", key, language });
    if (res?.ok) return;
    button.textContent = "Couldn't open Finder";
    button.title = res?.error || "";
    setTimeout(() => {
      button.textContent = label;
      button.title = "Show this episode's .srt file in Finder";
    }, 4000);
  });
  return button;
}

function render() {
  const query = normalize($("search").value);
  const visible = shows.filter((s) => !query || s.search.includes(query));
  $("shows").replaceChildren(...visible.map(renderShow));
  const total = shows.reduce((n, s) => n + s.episodes.length, 0);
  $("summary").textContent = `${shows.length} ${shows.length === 1 ? "show" : "shows"} · ${total} ${total === 1 ? "video" : "videos"}`;
  const offline = serverUp || companionSeen ? "" : " The companion isn't running, so only imported subtitles are listed.";
  $("offline").hidden = serverUp || !companionSeen;
  const nothing = $("offline").hidden
    ? `Nothing yet. Turn Dubtitles on for a site and play an episode, or import subtitles.${offline}`
    : "";
  const message = !shows.length ? nothing : !visible.length ? "No shows match your search." : offline.trim();
  $("message").hidden = !message;
  $("message").textContent = message;
}

async function load() {
  const res = await chrome.runtime.sendMessage({ type: "library" });
  serverUp = !!res?.server;
  companionSeen = !!res?.companionSeen;
  shows = build(res?.entries || []);
  render();
  clearTimeout(retry);
  if (!serverUp && companionSeen) retry = setTimeout(load, 3000);
}

function askDelete(ep, language, showName) {
  pendingDelete = { key: ep.key, language };
  const code = ep.season != null && ep.episode != null ? ` S${ep.season} E${ep.episode}` : "";
  $("confirm-title").textContent = `Delete the ${language.toUpperCase()} subtitles for ${showName}${code}?`;
  $("confirm").hidden = false;
  $("cancel").focus();
}

function closeConfirm() {
  $("confirm").hidden = true;
  pendingDelete = null;
}

function showResult(text) {
  $("transfer-result").hidden = !text;
  $("transfer-result").textContent = text;
}

async function exportAll() {
  const { episodes = [] } = (await chrome.runtime.sendMessage({ type: "export" })) || {};
  if (!episodes.length) return showResult("There is nothing to export yet.");
  const file = {
    format: "dubtitles",
    version: 1,
    exportedAt: new Date().toISOString(),
    notice: "Personal use only. Contains copyrighted dialogue. Do not share or distribute.",
    episodes,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
  const link = Object.assign(document.createElement("a"), {
    href: url,
    download: `dubtitles-${new Date().toISOString().slice(0, 10)}.json`,
  });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  showResult(`Exported ${episodes.length} ${episodes.length === 1 ? "subtitle set" : "subtitle sets"}.`);
}

async function importFile(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data?.format !== "dubtitles" || !Array.isArray(data.episodes)) throw new Error("not a Dubtitles export");
    const res = await chrome.runtime.sendMessage({ type: "import", episodes: data.episodes });
    if (!res?.ok) throw new Error(res?.error || "import failed");
    const parts = [`Imported ${res.added + res.replaced}`];
    if (res.replaced) parts.push(`${res.replaced} replaced earlier imports`);
    if (res.skipped) parts.push(`${res.skipped} skipped as unreadable`);
    showResult(parts.join(" · ") + ".");
    load();
  } catch (err) {
    showResult(`That file couldn't be imported: ${err.message}.`);
  }
}

async function downloadLog() {
  const res = await chrome.runtime.sendMessage({ type: "read-log" });
  const file = { exportedAt: new Date().toISOString(), version: res?.version, userAgent: res?.userAgent, entries: res?.entries || [] };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: "application/json" }));
  const link = Object.assign(document.createElement("a"), {
    href: url,
    download: `dubtitles-log-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`,
  });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$("download-log").addEventListener("click", downloadLog);
$("search").addEventListener("input", render);
$("export").addEventListener("click", exportAll);
$("import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", (e) => {
  const [file] = e.target.files;
  if (file) importFile(file);
  e.target.value = "";
});
$("cancel").addEventListener("click", closeConfirm);
$("confirm-delete").addEventListener("click", async () => {
  const target = pendingDelete;
  closeConfirm();
  if (!target) return;
  await chrome.runtime.sendMessage({ type: "delete", ...target });
  load();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("confirm").hidden) closeConfirm();
});
load();
