const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const key = params.get("key") || "";
const language = params.get("lang") || "";
let cues = [];
let label = key;
let offline = false;

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function srtStamp(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

function normalize(text) {
  return (text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function render() {
  const query = normalize($("search").value.trim());
  const visible = cues.filter((c) => !query || normalize(c.text).includes(query));
  $("lines").replaceChildren(...visible.map((c) => {
    const li = document.createElement("li");
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = clock(c.start);
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = c.text;
    li.append(time, text);
    return li;
  }));
  const missing = offline
    ? "The companion app isn't running, so subtitles saved on this Mac can't be shown. Start it in the dubtitles folder with make start, then reload this page."
    : "No subtitles found for this episode.";
  const message = !cues.length ? missing : !visible.length ? "No lines match your search." : "";
  $("message").hidden = !message;
  $("message").textContent = message;
}

async function load() {
  const [ep, lib] = await Promise.all([
    chrome.runtime.sendMessage({ type: "episode", key, language }),
    chrome.runtime.sendMessage({ type: "library" }),
  ]);
  cues = ep?.cues || [];
  offline = !lib?.server && !!lib?.companionSeen;
  const entry = (lib?.entries || []).find((e) => e.key === key && e.language === language);
  const d = entry?.details || {};
  const code = d.season != null && d.episode != null ? ` · S${d.season} E${d.episode}` : "";
  label = (d.show || entry?.title || key) + code;
  $("heading").textContent = label;
  document.title = `${label} · Dubtitles`;
  $("meta").textContent = `${language.toUpperCase()} · ${cues.length} lines${entry?.source === "imported" ? " · imported" : ""}${d.episodeTitle ? ` · ${d.episodeTitle}` : ""}`;
  $("download").disabled = $("delete").disabled = !cues.length;
  render();
}

function download() {
  const body = cues.map((c, i) => `${i + 1}\n${srtStamp(c.start)} --> ${srtStamp(c.end)}\n${c.text}\n`).join("\n");
  const name = label.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "subtitles";
  const url = URL.createObjectURL(new Blob([body], { type: "application/x-subrip" }));
  Object.assign(document.createElement("a"), { href: url, download: `${name}.${language}.srt` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$("search").addEventListener("input", render);
$("download").addEventListener("click", download);
$("delete").addEventListener("click", () => {
  $("confirm").hidden = false;
  $("cancel").focus();
});
$("cancel").addEventListener("click", () => ($("confirm").hidden = true));
$("confirm-delete").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "delete", key, language });
  location.href = "library.html";
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("confirm").hidden = true;
});
load();
