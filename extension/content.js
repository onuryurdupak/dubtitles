(() => {
  if (window.top !== window || window.__dubtitles) return;
  window.__dubtitles = true;

  const COMPLETE = 0.99;
  const IDLE_LIMIT_MS = 10 * 60 * 1000;
  const LEAD_IN = 0.5;
  const OVERLAP = 1.0;

  const state = {
    enabled: false,
    siteOn: false,
    tabOff: false,
    language: "de",
    video: null,
    key: null,
    episode: null,
    offline: false,
    cues: [],
    starts: [],
    local: [],
    open: null,
    recording: false,
    status: "off",
    lastWant: null,
    lastWantSent: 0,
    lastPlaying: 0,
    host: null,
    box: null,
    shown: null,
    pollTimer: null,
    sentDetails: "",
    lastDetailsCheck: 0,
    stopped: false,
    timer: null,
  };

  const SEASON_EPISODE = [
    /\bS(?:eason)?\s*(\d{1,2})\s*[:.,\-|·]?\s*E(?:p(?:isode)?)?\.?\s*(\d{1,3})\b/i,
    /\b(?:Season|Staffel|Temporada|Saison|Stagione|Seizoen|Sezon|Säsong|Sæson|Sesong|Kausi)\s*(\d{1,2})\b\D{0,25}?(?:Episode|Folge|Episodio|Épisode|Aflevering|Bölüm|Odcinek|Avsnitt|Afsnit|Episodi|Jakso|Ep\.?)\s*(\d{1,3})\b/i,
    /\b(\d{1,2})\.\s*(?:Sezon|Staffel)\b\D{0,10}?(\d{1,3})\.\s*(?:Bölüm|Folge)\b/i,
  ];
  const PLATFORM_SUFFIX = /\s*[|\-–—]\s*(Disney\+|YouTube|Netflix|Prime Video|Amazon\.\w+|Max|HBO Max|Hulu|Apple TV\+?|Paramount\+|Crunchyroll|Joyn|RTL\+)\s*$/i;
  const PLATFORM_ONLY = /^(Disney\+|YouTube|Netflix|Prime Video|Max|Hulu|Apple TV\+?|Paramount\+|Crunchyroll)$/i;

  function cleanTitle(text) {
    const t = (text || "").replace(/^\(\d+\)\s*/, "").replace(PLATFORM_SUFFIX, "").replace(/^(Watch|Ansehen:?)\s+/i, "").trim();
    return PLATFORM_ONLY.test(t) ? "" : t;
  }

  function titleTexts() {
    const selector = '[data-uia*="title" i], [class*="title" i], [data-testid*="title" i], [aria-label*="season" i], [aria-label*="staffel" i]';
    const out = [];
    for (const el of [...document.querySelectorAll(selector)].slice(0, 80)) {
      const text = (el.innerText || el.getAttribute("aria-label") || "").trim();
      if (text.length > 1 && text.length < 200) out.push(text);
    }
    return out;
  }

  function findSeasonEpisode(texts) {
    for (const text of texts) {
      for (const pattern of SEASON_EPISODE) {
        const m = text && text.match(pattern);
        if (m) return { season: Number(m[1]), episode: Number(m[2]) };
      }
    }
    return {};
  }

  function detectDetails() {
    const ms = navigator.mediaSession?.metadata;
    const media = { title: ms?.title || "", artist: ms?.artist || "", album: ms?.album || "" };
    const page = cleanTitle(document.title);
    const netflix = document.querySelector('[data-uia="video-title"]');
    const netflixShow = netflix?.querySelector("h4")?.innerText?.trim() || "";
    const netflixEpisode = netflix ? [...netflix.querySelectorAll("span")].map((s) => s.innerText.trim()).filter(Boolean).pop() || "" : "";
    const youtube = /(^|\.)youtube\.com$/.test(location.hostname);

    const show = youtube ? media.artist || page : netflixShow || page || cleanTitle(media.album) || cleanTitle(media.title);
    let episodeTitle = youtube ? page || media.title : netflixEpisode || (media.title && media.title !== show ? media.title : "");
    const se = findSeasonEpisode([media.title, media.artist, media.album, ...titleTexts(), document.title]);
    episodeTitle = episodeTitle.replace(SEASON_EPISODE[0], "").replace(/^[\s:·\-–—"]+|["\s]+$/g, "");
    return { show, episodeTitle, pageTitle: document.title, ...se };
  }

  function reportDetails() {
    if (!state.enabled || !state.key || !state.video || !(state.recording || state.cues.length)) return;
    if (Date.now() - state.lastDetailsCheck < 5000) return;
    state.lastDetailsCheck = Date.now();
    const found = detectDetails();
    const signature = state.key + JSON.stringify(found);
    if (signature === state.sentDetails) return;
    state.sentDetails = signature;
    send({ type: "details", key: state.key, details: found });
  }

  function findVideos(root, out) {
    for (const v of root.querySelectorAll("video")) out.push(v);
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) findVideos(el.shadowRoot, out);
    return out;
  }

  function isPlaying(v) {
    return !v.paused && !v.ended && v.readyState >= 2;
  }

  function pickVideo(videos) {
    let best = null;
    let bestScore = 0;
    for (const v of videos) {
      if (!(v.readyState > 0 || v.duration > 0)) continue;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (!area) continue;
      const score = area + (isPlaying(v) ? 1e12 : 0);
      if (score > bestScore) {
        best = v;
        bestScore = score;
      }
    }
    return best;
  }

  function mainVideo() {
    const light = pickVideo(document.querySelectorAll("video"));
    if (light && isPlaying(light)) return light;
    return pickVideo(findVideos(document, [])) || light;
  }

  function siteDomain() {
    return location.hostname.replace(/^www\./, "");
  }

  function episodeKey() {
    const path = location.pathname.replace(/\/+$/, "");
    const v = new URLSearchParams(location.search).get("v");
    return location.host + path + (v ? "?v=" + v : "");
  }

  function alive() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  // A reloaded or updated extension leaves this old copy running in open tabs, where every chrome.* call throws.
  function shutdown() {
    if (state.stopped) return;
    state.stopped = true;
    clearInterval(state.timer);
    clearTimeout(state.pollTimer);
    attach(null);
    state.host?.remove();
  }

  function send(message) {
    if (!alive()) {
      shutdown();
      return Promise.resolve(null);
    }
    try {
      return chrome.runtime.sendMessage(message).catch(() => null);
    } catch {
      shutdown();
      return Promise.resolve(null);
    }
  }

  function adShowing() {
    return !!document.querySelector(".ad-showing");
  }

  function playing() {
    const v = state.video;
    return !!v && !v.paused && !v.seeking && v.readyState >= 3 && !adShowing();
  }

  function duration() {
    const d = state.video?.duration;
    return Number.isFinite(d) && d > 0 ? d : null;
  }

  function union(intervals) {
    const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const [a, b] of sorted) {
      if (out.length && a <= out[out.length - 1][1] + 1) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
      else out.push([a, b]);
    }
    return out;
  }

  function knownCoverage() {
    const ep = state.episode || {};
    return union([...(ep.coverage || []), ...(ep.pendingCoverage || []), ...state.local]);
  }

  function covered(t) {
    return knownCoverage().some(([a, b]) => t >= a - LEAD_IN && t <= b - OVERLAP);
  }

  function fraction(intervals) {
    const d = duration();
    if (!d) return 0;
    const all = state.open ? union([...intervals, [state.open[0], state.open[1]]]) : intervals;
    return Math.min(1, all.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, d) - Math.max(a, 0)), 0) / d);
  }

  function wantsRecording() {
    const v = state.video;
    if (!state.enabled || !v || !state.key || state.offline || adShowing()) return false;
    if (Date.now() - state.lastPlaying > IDLE_LIMIT_MS) return false;
    if (fraction(knownCoverage()) >= COMPLETE) return false;
    return !covered(v.currentTime);
  }

  function closeOpenRange() {
    if (state.open && state.open[1] > state.open[0]) state.local = union([...state.local, state.open]);
    state.open = null;
  }

  function trackOpenRange() {
    const v = state.video;
    if (!state.recording || !v) return closeOpenRange();
    if (!playing()) return;
    const t = v.currentTime;
    if (state.open && t >= state.open[1] - 0.5 && t <= state.open[1] + 3) state.open[1] = t;
    else {
      closeOpenRange();
      state.open = [t, t];
    }
  }

  function sample() {
    const v = state.video;
    if (!v || !state.enabled) return;
    if (playing()) state.lastPlaying = Date.now();
    if (!state.recording && (!state.lastWant || state.status === "other-tab")) return;
    send({
      type: "timeline",
      sample: { k: state.key, l: state.language, w: Date.now(), t: v.currentTime, p: playing(), r: v.playbackRate },
    });
  }

  async function evaluate(force = false) {
    trackOpenRange();
    const want = wantsRecording();
    const now = Date.now();
    if (!force && want === state.lastWant && now - state.lastWantSent < 5000) return;
    state.lastWant = want;
    state.lastWantSent = now;
    if (!state.enabled && !state.recording) {
      state.status = "off";
      return;
    }
    const res = await send({
      type: "want",
      want,
      domain: siteDomain(),
      key: state.key,
      language: state.language,
      title: document.title,
      url: location.href,
      duration: duration(),
    });
    const wasRecording = state.recording;
    state.recording = !!res?.recording;
    state.status = res?.status || "idle";
    if (state.recording && !wasRecording) sample();
    if (!state.recording) closeOpenRange();
  }

  const playbackEvents = ["play", "playing", "pause", "waiting", "seeking", "seeked", "ratechange", "stalled", "ended"];

  function onPlayback() {
    sample();
    evaluate();
  }

  function onTimeUpdate() {
    render();
    evaluate();
  }

  function attach(video) {
    if (state.video === video) return;
    if (state.video) {
      for (const e of playbackEvents) state.video.removeEventListener(e, onPlayback);
      state.video.removeEventListener("timeupdate", onTimeUpdate);
    }
    state.video = video;
    if (video) {
      for (const e of playbackEvents) video.addEventListener(e, onPlayback);
      video.addEventListener("timeupdate", onTimeUpdate);
    }
  }

  function ensureOverlay() {
    if (state.host) return;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;display:none;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>
      .box { position:absolute; left:5%; right:5%; bottom:10%; text-align:center; }
      .line { display:inline; color:#fff; font-family: system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
        font-weight:600; line-height:1.3; white-space:pre-wrap; background:rgba(0,0,0,.55); padding:.05em .3em;
        border-radius:.15em; box-decoration-break:clone; -webkit-box-decoration-break:clone;
        text-shadow: 0 0 2px #000, 0 0 2px #000; }
    </style><div class="box"></div>`;
    state.host = host;
    state.box = shadow.querySelector(".box");
  }

  function placeOverlay() {
    const parent = document.fullscreenElement && document.fullscreenElement !== state.video
      ? document.fullscreenElement
      : document.documentElement;
    if (state.host.parentNode !== parent) parent.appendChild(state.host);
  }

  function cueAt(time) {
    const { starts, cues } = state;
    let lo = 0;
    let hi = starts.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= time) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found >= 0 && time <= cues[found].end ? cues[found] : null;
  }

  function render() {
    const v = state.video;
    if (!state.host || !v || !state.enabled || !state.cues.length) {
      if (state.host) state.host.style.display = "none";
      return;
    }
    placeOverlay();
    const r = v.getBoundingClientRect();
    const s = state.host.style;
    s.display = "block";
    s.left = r.left + "px";
    s.top = r.top + "px";
    s.width = r.width + "px";
    s.height = r.height + "px";
    state.box.style.fontSize = Math.max(16, r.height * 0.045) + "px";

    const cue = cueAt(v.currentTime);
    if (cue === state.shown) return;
    state.shown = cue;
    state.box.replaceChildren();
    if (!cue) return;
    cue.text.split("\n").forEach((text, i) => {
      if (i) state.box.appendChild(document.createElement("br"));
      const span = document.createElement("span");
      span.className = "line";
      span.textContent = text;
      state.box.appendChild(span);
    });
  }

  async function loadEpisode() {
    clearTimeout(state.pollTimer);
    const { key, language } = state;
    if (!state.enabled || !key) return;
    const res = await send({ type: "episode", key, language });
    if (key !== state.key || language !== state.language) return;
    state.offline = !res || !!res.offline;
    if (res && (!state.offline || res.imported)) {
      state.episode = res;
      state.cues = res.cues || [];
      state.starts = state.cues.map((c) => c.start);
      state.shown = undefined;
    }
    const busy = state.offline || state.recording || (res?.jobs || []).length > 0;
    state.pollTimer = setTimeout(loadEpisode, busy ? 10000 : 60000);
  }

  function resetEpisode() {
    state.episode = null;
    state.cues = [];
    state.starts = [];
    state.local = [];
    state.open = null;
    state.shown = undefined;
  }

  function checkPage() {
    if (!alive()) return shutdown();
    attach(mainVideo());
    const key = episodeKey();
    if (key !== state.key) {
      closeOpenRange();
      state.key = key;
      resetEpisode();
      loadEpisode();
      evaluate(true);
      return;
    }
    sample();
    evaluate();
    reportDetails();
  }

  function info() {
    const ep = state.episode || {};
    return {
      key: state.key,
      domain: siteDomain(),
      language: state.language,
      imported: !!ep.imported,
      url: location.href,
      title: document.title,
      hasVideo: !!state.video,
      duration: duration(),
      offline: state.offline,
      cues: state.cues.length,
      hasData: state.cues.length > 0 || (ep.coverage || []).length > 0,
      transcribed: fraction(union(ep.coverage || [])),
      known: fraction(knownCoverage()),
      jobs: ep.jobs || [],
      recording: state.recording,
      status: state.status,
      wants: !!state.lastWant,
      playing: playing(),
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "info") sendResponse(info());
    else if (message.type === "reevaluate") evaluate(true);
    else if (message.type === "tab-override") applyEnabled({ tabOff: message.off });
    else if (message.type === "episode-deleted" && (!message.key || (message.key === state.key && message.language === state.language))) {
      resetEpisode();
      loadEpisode();
      evaluate(true);
    }
    return false;
  });

  function applyEnabled(changes) {
    Object.assign(state, changes);
    const enabled = state.siteOn && !state.tabOff;
    if (enabled === state.enabled) return;
    state.enabled = enabled;
    state.shown = undefined;
    if (enabled) loadEpisode();
    evaluate(true);
  }

  chrome.storage.local.get({ sites: {}, language: "de" }).then((s) => {
    state.language = s.language;
    applyEnabled({ siteOn: s.sites[siteDomain()] === true });
    evaluate(true);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.sites && !changes.language)) return;
    if (changes.sites) applyEnabled({ siteOn: (changes.sites.newValue || {})[siteDomain()] === true });
    if (changes.language) {
      state.language = changes.language.newValue;
      closeOpenRange();
      resetEpisode();
    }
    state.shown = undefined;
    if (state.enabled) loadEpisode();
    evaluate(true);
  });

  ensureOverlay();
  send({ type: "hello", domain: siteDomain() }).then((res) => {
    if (res?.tabOff) applyEnabled({ tabOff: true });
  });
  checkPage();
  state.timer = setInterval(checkPage, 1000);
  const loop = () => {
    if (state.stopped) return;
    render();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
})();
