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
    // The page's address, and the key its subtitles are saved under. They differ when the episode was
    // saved under another address (see findSavedEpisode).
    pageKey: null,
    key: null,
    match: null,
    episode: null,
    loadedFor: null,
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
    foundEpisode: {},
    bar: null,
    lastDetailsCheck: 0,
    stopped: false,
    timer: null,
    clock: null,
    leads: {},
    barTimer: null,
  };

  // How long to wait for the player's progress bar before trusting the video's clock as it is, on a
  // site not known to restart its clock.
  const SETTLE_MS = 3000;
  const NUDGE_LIMIT = 6;
  const NUDGE_EVERY_MS = 2500;
  // Where a site restarts the video's clock when playback starts somewhere new (see clockKnown).
  // Disney+ restarts it at exactly 20 s. Other sites that do this are learned the first time it's
  // seen, and remembered.
  const KNOWN_LEADS = { "disneyplus.com": 20 };
  state.leads = { ...KNOWN_LEADS };
  const VERIFY_MS = 10000;
  // How long, counted from when the video first plays, to look for the episode under another address
  // before treating it as a new one. Recording doesn't wait meanwhile; only its upload does.
  const MATCH_MS = 30000;
  const MATCH_EVERY_MS = 2000;
  // Shifts closer than this are the same one, measured a little differently.
  const SAME_SHIFT = 0.75;

  const SEASON_EPISODE = [
    /\bS(?:eason|t\.?)?\s*(\d{1,2})\s*[:.,\-|·]?\s*(?:E(?:p(?:isode)?)?|F(?:olge)?)\.?\s*(\d{1,3})\b/i,
    /\b(?:Season|Staffel|Temporada|Saison|Stagione|Seizoen|Sezon|Säsong|Sæson|Sesong|Kausi)\s*(\d{1,2})\b\D{0,25}?(?:Episode|Folge|Episodio|Épisode|Aflevering|Bölüm|Odcinek|Avsnitt|Afsnit|Episodi|Jakso|Ep\.?)\s*(\d{1,3})\b/i,
    /\b(\d{1,2})\.\s*(?:Sezon|Staffel)\b\D{0,10}?(\d{1,3})\.\s*(?:Bölüm|Folge)\b/i,
  ];
  const PLATFORM_SUFFIX = /\s*[|\-–—]\s*(Disney\+|YouTube|Netflix|Prime Video|Amazon\.\w+|Max|HBO Max|Hulu|Apple TV\+?|Paramount\+|Crunchyroll|Joyn|RTL\+)\s*$/i;
  const PLATFORM_ONLY = /^(Disney\+|YouTube|Netflix|Prime Video|Max|Hulu|Apple TV\+?|Paramount\+|Crunchyroll)$/i;

  function cleanTitle(text) {
    const t = (text || "").replace(/^\(\d+\)\s*/, "").replace(PLATFORM_SUFFIX, "").replace(/^(Watch|Ansehen:?)\s+/i, "").trim();
    return PLATFORM_ONLY.test(t) ? "" : t;
  }

  const TITLE_SELECTOR = '[data-uia*="title" i], [class*="title" i], [data-testid*="title" i], [aria-label*="season" i], [aria-label*="staffel" i], [aria-label*="episode" i], [aria-label*="folge" i]';
  // Cards for the next or another episode carry their own season and episode numbers.
  const OTHER_EPISODE = /up[\s_-]?next|next[\s_-]?(?:episode|up|video|title|card)|prev(?:ious)?[\s_-]?episode|autoplay|recommend|suggest|related|nächste|vorherige|weitere folge/i;
  // Near the end, players show the next episode's code, sometimes without marking it as such.
  const END_GUARD = 180;

  function aboutOtherEpisode(el) {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement || node.getRootNode()?.host) {
      const marks = [node.id, node.className?.baseVal ?? node.className, node.getAttribute("data-testid"), node.getAttribute("data-uia"), node.getAttribute("aria-label")];
      if (marks.some((m) => typeof m === "string" && OTHER_EPISODE.test(m))) return true;
    }
    return false;
  }

  // Players such as Disney+'s are built from web components, so look inside their shadow roots too.
  function titleElements(root, out, depth = 0) {
    for (const el of root.querySelectorAll(TITLE_SELECTOR)) {
      if (out.length >= 120) return out;
      out.push(el);
    }
    if (depth < 4) for (const el of root.querySelectorAll("*")) if (el.shadowRoot) titleElements(el.shadowRoot, out, depth + 1);
    return out;
  }

  function titleTexts() {
    const out = [];
    for (const el of titleElements(document, [])) {
      if (aboutOtherEpisode(el)) continue;
      const text = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (text.length > 1 && text.length < 200) out.push(text);
    }
    return out;
  }

  function seasonEpisodes(texts) {
    const found = [];
    for (const text of texts) {
      for (const pattern of SEASON_EPISODE) {
        const m = text && text.match(pattern);
        if (!m) continue;
        // Players often write the title right after the code, as in "S1:E3 Sweet Taste of Liberty".
        const rest = text.slice(m.index + m[0].length).replace(/^[\s:·\-–—"„“]+|["“”\s]+$/g, "");
        found.push({ season: Number(m[1]), episode: Number(m[2]), titleAfter: rest.length < 120 ? rest : "" });
        break;
      }
    }
    return found;
  }

  // Only trust a code when the page shows a single one. Two different codes usually mean one of
  // them belongs to another episode, such as the next one, and there's no telling which.
  function findSeasonEpisode(texts) {
    const found = seasonEpisodes(texts);
    if (new Set(found.map((f) => `${f.season}x${f.episode}`)).size !== 1) return {};
    return found.find((f) => f.titleAfter) || found[0];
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
    const v = state.video;
    const d = episodeDuration();
    const nearEnd = d && v && now() > d - END_GUARD;
    const { titleAfter, ...se } = nearEnd ? {} : findSeasonEpisode([media.title, media.artist, media.album, ...titleTexts(), document.title]);
    episodeTitle = episodeTitle.replace(SEASON_EPISODE[0], "").replace(/^[\s:·\-–—"]+|["\s]+$/g, "");
    if ((!episodeTitle || episodeTitle === show) && titleAfter && titleAfter !== show) episodeTitle = titleAfter;
    readProgressBar();
    const bar = barRange();
    const range = bar || playableRange();
    const play = range ? { playStart: range[0], playEnd: range[1], playEndFrom: bar ? "progress bar" : "loaded part" } : {};
    return { show, episodeTitle, pageTitle: document.title, ...se, ...play };
  }

  function reportDetails() {
    if (!state.enabled || !state.key || !state.video || !(state.recording || state.cues.length)) return;
    if (Date.now() - state.lastDetailsCheck < 5000) return;
    state.lastDetailsCheck = Date.now();
    const found = detectDetails();
    // Keep the first season and episode found for a video, so a later "next episode" card can't replace them.
    const first = state.foundEpisode[state.key];
    if (first) Object.assign(found, first);
    else if (found.season != null && found.episode != null) {
      state.foundEpisode[state.key] = { season: found.season, episode: found.episode, ...(found.episodeTitle ? { episodeTitle: found.episodeTitle } : {}) };
    }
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

  // Subtitles, recordings and everything else are timed in "episode time": the video's clock as it
  // runs when the episode is played from the beginning. Disney+ restarts the clock at 20 s whenever
  // playback starts somewhere else (resuming, jumping, even after a reload), so its clock alone says
  // nothing about where in the episode it is. Episode time is then the clock plus a shift, measured
  // from the player's progress bar. Until the shift is known, no subtitles are shown and nothing is
  // recorded.
  function clockKnown() {
    const c = state.clock;
    return !!c && c.known && c.video === state.video && c.key === state.key;
  }

  function now() {
    return state.video.currentTime + (clockKnown() ? state.clock.shift : 0);
  }

  function episodeDuration() {
    const d = duration();
    return d && clockKnown() ? d + state.clock.shift : d;
  }

  function siteLead() {
    const lead = state.leads[siteDomain()];
    return Number.isFinite(lead) ? lead : null;
  }

  // Where the video's clock was when its current playback started, from the seeking event that began it.
  const loadClocks = new WeakMap();

  function newClock(video) {
    stopWatchingBar();
    state.clock = video ? {
      video, key: state.key, shift: 0, known: false, since: Date.now(), loadClock: loadClocks.get(video),
      nudges: 0, nudgedAt: 0, checkedAt: 0,
    } : null;
  }

  document.addEventListener("seeking", (e) => {
    const v = e.target;
    if (!(v instanceof HTMLMediaElement)) return;
    loadClocks.set(v, v.currentTime);
    const c = state.clock;
    if (!c || c.video !== v) return;
    // On a site that restarts its clock, any jump can mean a new clock, so measure it again.
    if (siteLead() != null) {
      newClock(v);
      watchBar();
    } else {
      // Check the next time the bar shows, in case this jump restarted the clock.
      c.loadClock = v.currentTime;
      c.checkedAt = 0;
    }
  }, true);

  // The playable range is on the video's clock, which only matches episode time when it isn't shifted.
  // On some platforms it doesn't start at 0, for example when a logo screen comes before the episode.
  // Disney+ reports only the part loaded so far, so there it ends too early until the whole episode
  // has loaded.
  function playableRange() {
    if (clockKnown() && state.clock.shift !== 0) return null;
    const s = state.video?.seekable;
    if (!s || !s.length) return null;
    const start = s.start(0);
    const end = s.end(s.length - 1);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 60) return null;
    const d = duration();
    if (d && end > d + 1) return null;
    return [Math.round(start * 10) / 10, Math.round(end * 10) / 10];
  }

  function progressBars(root, out, depth = 0) {
    for (const el of root.querySelectorAll('[role="slider"], [role="progressbar"], [aria-valuemax], input[type="range"]')) out.push(el);
    if (depth < 4) for (const el of root.querySelectorAll("*")) if (el.shadowRoot) progressBars(el.shadowRoot, out, depth + 1);
    return out;
  }

  function barValues(el) {
    const max = Number(el.getAttribute("aria-valuemax") ?? el.max);
    const now = Number(el.getAttribute("aria-valuenow") ?? el.value);
    const min = Number(el.getAttribute("aria-valuemin") ?? el.min) || 0;
    if (!Number.isFinite(max) || !Number.isFinite(now) || max - min < 60 || max - min > 4 * 3600) return null;
    return { max, now, min };
  }

  const THUMB = /thumb|handle|knob/i;
  const FILL = /played|elapsed|fill|__progress\b/i;
  const NOT_POSITION = /seekable|buffer|loaded|volume/i;

  // The bar's position, counted from its start, to a fraction of a second: where its thumb or filled
  // part is drawn. Its aria-valuenow is in whole seconds, and Disney+ updates it only when the
  // controls appear.
  function drawnPosition(el, min, max) {
    for (const scope of [el.parentElement, el.parentElement?.parentElement]) {
      if (!scope) continue;
      for (const part of scope.querySelectorAll("*")) {
        const cls = String(part.className?.baseVal ?? part.className ?? "");
        if (NOT_POSITION.test(cls)) continue;
        const value = THUMB.test(cls) ? part.style.left : FILL.test(cls) ? part.style.width : "";
        if (!value.trim().endsWith("%")) continue;
        const pct = parseFloat(value);
        if (Number.isFinite(pct) && pct >= 0 && pct <= 100) return (pct / 100) * (max - min);
      }
    }
    return null;
  }

  // The progress bar as it's drawn right now, or null when the player isn't showing one.
  function readBar() {
    const v = state.video;
    if (!v) return null;
    for (const el of progressBars(document, [])) {
      const values = barValues(el);
      if (!values) continue;
      const pos = drawnPosition(el, values.min, values.max);
      if (pos != null) return { t: v.currentTime, pos, length: values.max - values.min };
    }
    return null;
  }

  function stopWatchingBar() {
    clearInterval(state.barTimer);
    state.barTimer = null;
  }

  // Disney+ shows its controls, and so its progress bar, when the mouse moves over the video.
  function nudgeControls(c) {
    if (c.nudges >= NUDGE_LIMIT || Date.now() - c.nudgedAt < NUDGE_EVERY_MS) return;
    c.nudges++;
    c.nudgedAt = Date.now();
    // Right after a page loads, Disney+ ignores the mouse while it shows its title and rating, so this
    // is repeated, each time at a slightly different spot so it counts as a move.
    const r = state.video.getBoundingClientRect();
    const x = r.left + r.width / 2 + c.nudges * 7;
    const y = r.top + r.height / 2 + c.nudges * 3;
    const target = document.elementFromPoint(x, y);
    for (const type of ["pointermove", "mousemove"]) {
      const Event = type === "pointermove" ? PointerEvent : MouseEvent;
      target?.dispatchEvent(new Event(type, { bubbles: true, composed: true, clientX: x, clientY: y }));
    }
  }

  // The bar's drawn position lags behind the clock by up to one redraw, so the reading with the
  // largest lead is the closest. Readings count only while the bar moves along with the clock,
  // which also rules out sliders that aren't the progress bar.
  function fitBar(readings) {
    const recent = readings.filter((r) => readings[readings.length - 1].t - r.t <= 2);
    if (recent.length < 4) return null;
    const first = recent[0];
    const last = recent[recent.length - 1];
    if (last.t - first.t < 0.5 || Math.abs(last.pos - first.pos - (last.t - first.t)) > 0.5) return null;
    const best = recent.reduce((a, b) => (b.pos - b.t > a.pos - a.t ? b : a));
    return { lead: best.pos - best.t, length: best.length };
  }

  // Watches the progress bar for a few seconds, about ten times a second, to measure the clock's shift.
  function watchBar() {
    const c = state.clock;
    if (state.barTimer || !c || !state.enabled) return;
    const readings = [];
    const started = Date.now();
    state.barTimer = setInterval(() => {
      if (state.clock !== c || state.stopped || !state.enabled || Date.now() - started > 5000) return stopWatchingBar();
      if (!playing()) return;
      const reading = readBar();
      if (!reading) {
        if (!c.known) nudgeControls(c);
        return;
      }
      readings.push(reading);
      const fit = fitBar(readings);
      if (fit) {
        stopWatchingBar();
        settleClock(c, fit);
      }
    }, 100);
  }

  function setShift(c, shift) {
    if (c.known && Math.abs(shift - c.shift) < SAME_SHIFT) return;
    // Close what was played on the old clock before switching to the new one.
    if (c.known) {
      sample(false);
      closeOpenRange();
    }
    c.shift = shift;
    c.known = true;
    state.shown = undefined;
    console.info(`[Dubtitles] episode time is the video's clock ${shift ? `+ ${shift.toFixed(2)} s` : "as it is"}`);
    sample();
    evaluate(true);
  }

  function forgetShift(c, why) {
    c.restarted = true;
    if (!c.known) return;
    sample(false);
    closeOpenRange();
    c.known = false;
    state.shown = undefined;
    console.info(`[Dubtitles] ${why}`);
    evaluate(true);
  }

  // The bar's position plus the site's lead is episode time: a player that doesn't restart its clock
  // stays within a minute of its bar. When the clock is far from the bar, the player has restarted it
  // where this playback began, which is then the site's lead.
  function settleClock(c, fit) {
    c.checkedAt = Date.now();
    let lead = siteLead();
    const offset = -fit.lead;
    if (lead == null && (offset < -2 || offset > 60)) {
      // Restarted, but where the clock restarted wasn't seen: show nothing until the next jump shows it.
      if (!Number.isFinite(c.loadClock)) return forgetShift(c, "the player restarted its clock somewhere unknown; waiting for a jump");
      c.restarted = true;
      lead = Math.round(c.loadClock * 100) / 100;
      state.leads[siteDomain()] = lead;
      chrome.storage.local.get({ clockLeads: {} }).then(({ clockLeads }) => {
        chrome.storage.local.set({ clockLeads: { ...clockLeads, [siteDomain()]: lead } });
      }).catch(() => {});
    }
    let shift = lead == null ? 0 : fit.lead + lead;
    if (Math.abs(shift) < SAME_SHIFT) shift = 0;
    setShift(c, shift);
    state.bar = { key: state.key, length: fit.length, offset: shift - fit.lead };
  }

  // Called every second: measure the clock when it's unknown, and check it again while the player
  // shows its bar anyway.
  function checkClock() {
    const c = state.clock;
    if (!c || !state.enabled || !state.video) return;
    if (!c.known) {
      watchBar();
      if (siteLead() == null && !c.restarted && Date.now() - c.since > SETTLE_MS) setShift(c, 0);
    } else if (Date.now() - c.checkedAt > VERIFY_MS && readBar()) {
      c.checkedAt = Date.now();
      watchBar();
    }
  }

  const barReadings = new WeakMap();

  // The player's own progress bar knows the episode's full length even when the video element
  // doesn't (Disney+). A bar counts only if its position moved along with the video since the last
  // look, which rules out volume sliders, and matches episode time give or take a fixed offset of
  // up to a minute: some players count from where the episode begins while the video's timeline
  // starts earlier. A bar that isn't updated while hidden falls behind, so the smallest offset seen
  // is the right one.
  function readProgressBar() {
    const v = state.video;
    if (!v || !clockKnown()) return;
    const t = now();
    const loaded = playableRange();
    for (const el of progressBars(document, [])) {
      const values = barValues(el);
      if (!values) continue;
      const { max, now: value, min } = values;
      const before = barReadings.get(el);
      barReadings.set(el, { now: value, t });
      if (!before || t - before.t < 3 || Math.abs(value - before.now - (t - before.t)) > 2) continue;
      const offset = t - (value - min);
      if (offset < -2 || offset > 60) continue;
      const length = max - min;
      if (loaded && Math.max(0, offset) + length < loaded[1] - 5) continue;
      const bar = state.bar?.key === state.key ? state.bar : null;
      state.bar = { key: state.key, length, offset: bar ? Math.min(bar.offset, offset) : offset };
      return;
    }
  }

  function barRange() {
    if (state.bar?.key !== state.key) return null;
    const start = Math.max(0, state.bar.offset);
    return [Math.round(start * 10) / 10, Math.round((start + state.bar.length) * 10) / 10];
  }

  // What a percentage is measured against. Best is the player's progress bar, now or as saved on
  // an earlier visit. Otherwise it's the playable range, or else the whole video, ending at the
  // furthest point known: what the player reports now or reported before, the video's length, or
  // the furthest point already recorded.
  function span() {
    const bar = barRange();
    if (bar) return bar;
    const ep = state.episode || {};
    const saved = ep.details || {};
    if (saved.playEndFrom === "progress bar" && Number.isFinite(saved.playStart) && Number.isFinite(saved.playEnd)) {
      return [saved.playStart, saved.playEnd];
    }
    const range = playableRange();
    const ends = [range?.[1], saved.playEnd, episodeDuration(), ...(ep.coverage || []).map(([, b]) => b)];
    const end = Math.max(0, ...ends.filter(Number.isFinite));
    const start = range ? range[0] : Number.isFinite(saved.playStart) ? saved.playStart : 0;
    return end - start >= 60 ? [start, end] : null;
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

  function fraction(intervals) {
    const range = span();
    if (!range) return 0;
    const [from, to] = range;
    const all = state.open ? union([...intervals, [state.open[0], state.open[1]]]) : intervals;
    return Math.min(1, all.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0) / (to - from));
  }

  function episodeId() {
    return `${state.key}|${state.language}`;
  }

  function clock(t) {
    const s = Math.max(0, Math.floor(t));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  // Why this tab shouldn't be recording right now, or "" if it should. The reason goes into the
  // companion's log when a recording stops.
  function stopReason() {
    const v = state.video;
    if (!state.enabled) return "turned off";
    if (!v) return "no video on the page";
    if (!state.key) return "no page address";
    if (state.offline) return "companion not reachable";
    if (adShowing()) return "ad showing";
    // Until the episode's saved subtitles have loaded, every part looks missing. Recording then
    // would transcribe parts again and replace good subtitles, so wait for them.
    if (state.loadedFor !== episodeId()) {
      return state.previousKey ? `page address changed from ${state.previousKey}` : "saved subtitles still loading";
    }
    if (Date.now() - state.lastPlaying > IDLE_LIMIT_MS) return "not playing for over 10 minutes";
    if (!clockKnown()) return "waiting for the player's position in the episode";
    const range = span();
    const known = knownCoverage();
    const t = now();
    const where = `at ${clock(t)}`;
    if (fraction(known) >= COMPLETE) return `episode complete ${where}, length ${range ? clock(range[1] - range[0]) : "unknown"}`;
    const part = known.find(([a, b]) => t >= a - LEAD_IN && t <= b - OVERLAP);
    if (part) return `${where}, inside the part already recorded (${clock(part[0])}–${clock(part[1])})`;
    return "";
  }

  function closeOpenRange() {
    if (state.open && state.open[1] > state.open[0]) state.local = union([...state.local, state.open]);
    state.open = null;
  }

  function trackOpenRange() {
    const v = state.video;
    if (!state.recording || !v || !clockKnown()) return closeOpenRange();
    if (!playing()) return;
    const t = now();
    if (state.open && t >= state.open[1] - 0.5 && t <= state.open[1] + 3) state.open[1] = t;
    else {
      closeOpenRange();
      state.open = [t, t];
    }
  }

  // A sample says where in the episode the video is, so the recording's audio can be placed. While
  // the clock is unknown, it only says that the video isn't playing at a known point.
  function sample(known = true) {
    const v = state.video;
    if (!v || !state.enabled) return;
    if (playing()) state.lastPlaying = Date.now();
    if (!state.recording && (!state.lastWant || state.status === "other-tab")) return;
    const p = known && playing() && clockKnown();
    send({
      type: "timeline",
      sample: { k: state.key, l: state.language, w: Date.now(), t: now(), p, r: v.playbackRate, d: episodeDuration() },
    });
  }

  async function evaluate(force = false) {
    trackOpenRange();
    const reason = stopReason();
    const want = !reason;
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
      reason,
      domain: siteDomain(),
      key: state.key,
      language: state.language,
      title: document.title,
      url: location.href,
      duration: episodeDuration(),
      provisional: matching(),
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
    newClock(video);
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

    const cue = clockKnown() ? cueAt(now()) : null;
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
      const firstLoad = state.loadedFor !== episodeId();
      state.episode = res;
      state.cues = res.cues || [];
      state.starts = state.cues.map((c) => c.start);
      state.shown = undefined;
      state.loadedFor = episodeId();
      if (firstLoad) evaluate(true);
    }
    // Look again once the companion is back, since only imported subtitles could be searched without it.
    const stale = state.match?.id !== matchId() || (state.match.offline && !state.offline);
    if (state.key === state.pageKey && !hasSaved(res) && stale) findSavedEpisode();
    const busy = state.offline || state.recording || (res?.jobs || []).length > 0;
    state.pollTimer = setTimeout(loadEpisode, busy ? 10000 : 60000);
  }

  function hasSaved(res) {
    return !!res && ((res.cues || []).length > 0 || (res.coverage || []).length > 0 || (res.jobs || []).length > 0);
  }

  function matchId() {
    return `${state.pageKey}|${state.language}`;
  }

  // True while looking for this episode under another address. Recording goes on meanwhile, but
  // its upload waits until settleMatch says where the recording belongs.
  function matching() {
    const m = state.match;
    return !!m && m.id === matchId() && !m.done;
  }

  function useKey(key) {
    if (state.clock?.key === state.key) state.clock.key = key;
    if (state.bar?.key === state.key) state.bar.key = key;
    state.key = key;
  }

  // Ends a look and says where what was recorded meanwhile belongs: under the episode found (to),
  // under this page's address (to left out), or nowhere (to is null).
  function settleMatch(m, to = m.key) {
    if (m.done) return Promise.resolve();
    m.done = true;
    return send({ type: "settle-key", key: m.key, to, language: m.language });
  }

  // Stops looking when the page or language changes, keeping what was recorded under its address.
  function abandonMatch() {
    if (state.match && !state.match.done) settleMatch(state.match);
    state.match = null;
  }

  // Episode-time ranges this page has recorded so far.
  function recordedHere() {
    return union([...state.local, ...(state.open ? [[state.open[0], state.open[1]]] : [])]);
  }

  // Nothing is saved under this page's address. Sites such as Disney+ don't always open an episode at
  // the same address, so look for it by show, season and episode among the saved and imported ones.
  async function findSavedEpisode() {
    if (state.match && !state.match.done) settleMatch(state.match);
    const m = {
      id: matchId(), key: state.pageKey, language: state.language, offline: state.offline,
      ready: false, done: false, until: 0, checkedAt: 0, busy: false,
    };
    state.match = m;
    const res = await send({ type: "find-episode", key: m.key, language: m.language });
    if (state.match !== m || m.done) return;
    m.ready = true;
    // Nothing of this site and language could match, so there's nothing to look for.
    if (!res?.candidates) settleMatch(m);
  }

  // Called with every page check while looking: reads the show, season and episode from the player
  // and asks for a saved episode with the same ones.
  async function checkSavedEpisode() {
    const m = state.match;
    if (!matching() || !m.ready || m.busy || !state.video) return;
    if (!m.until) {
      if (!playing()) return;
      m.until = Date.now() + MATCH_MS;
    }
    if (Date.now() > m.until) {
      console.info("[Dubtitles] no saved subtitles found for this episode under another address");
      settleMatch(m);
      return;
    }
    if (Date.now() - m.checkedAt < MATCH_EVERY_MS) return;
    m.checkedAt = Date.now();
    const found = detectDetails();
    if (!found.show || found.season == null || found.episode == null) return;
    // Right after autoplay moves on, the player can still show the previous episode for a moment,
    // so only trust what two readings in a row agree on.
    const seen = `${found.show}|${found.season}|${found.episode}`;
    if (m.seen !== seen) {
      m.seen = seen;
      return;
    }
    m.busy = true;
    try {
      const res = await send({
        type: "find-episode", key: m.key, language: m.language,
        show: found.show, season: found.season, episode: found.episode,
      });
      if (state.match !== m || m.done) return;
      if (!res?.key || state.key !== m.key) {
        await settleMatch(m);
        return;
      }
      // A recording made meanwhile goes to the episode found if it has something that episode is
      // missing. If not, it's dropped: added anyway, its few seconds would replace good subtitles.
      const saved = await send({ type: "episode", key: res.key, language: m.language });
      if (state.match !== m || m.done) return;
      const have = union(saved?.coverage || []);
      const adds = recordedHere().some(([a, b]) => b - a > 1 && !have.some(([x, y]) => x <= a + 1 && y >= b - 1));
      console.info(`[Dubtitles] this episode's subtitles are saved under ${res.key}${adds ? "; adding what was just recorded" : ""}`);
      await settleMatch(m, adds ? res.key : null);
      if (state.match !== m || state.key !== m.key) return;
      useKey(res.key);
      resetEpisode();
      await loadEpisode();
      evaluate(true);
    } finally {
      m.busy = false;
    }
  }

  function resetEpisode() {
    state.episode = null;
    state.loadedFor = null;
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
    if (key !== state.pageKey) {
      closeOpenRange();
      state.previousKey = state.key;
      state.pageKey = key;
      state.key = key;
      abandonMatch();
      newClock(state.video);
      resetEpisode();
      loadEpisode();
      evaluate(true);
      return;
    }
    checkClock();
    sample();
    evaluate();
    checkSavedEpisode();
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
      duration: episodeDuration(),
      waitingForPosition: state.enabled && !!state.video && !clockKnown() && Date.now() - (state.clock?.since ?? Date.now()) > SETTLE_MS,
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

  chrome.storage.local.get({ sites: {}, language: "de", clockLeads: {} }).then((s) => {
    state.language = s.language;
    state.leads = { ...KNOWN_LEADS, ...s.clockLeads, ...state.leads };
    applyEnabled({ siteOn: s.sites[siteDomain()] === true });
    evaluate(true);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.sites && !changes.language)) return;
    if (changes.sites) applyEnabled({ siteOn: (changes.sites.newValue || {})[siteDomain()] === true });
    if (changes.language) {
      state.language = changes.language.newValue;
      closeOpenRange();
      // A match found for the other language doesn't count for this one, so look again.
      useKey(state.pageKey);
      abandonMatch();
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
