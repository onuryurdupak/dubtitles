import json
import os
import queue
import re
import signal
import subprocess
import threading
import time
import traceback
from dataclasses import asdict
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import coverage, store
from .cues import MAX_CHARS, Cue, Timeline, _ends_sentence, _wrap, to_srt
from .pipeline import process

HOST = "127.0.0.1"
PORT = 8765
EXTENSION_ID = os.environ.get("DUBTITLES_EXTENSION_ID", "bmllomfcalgbipbklfanambicnajkiio")
ALLOWED_ORIGIN = f"chrome-extension://{EXTENSION_ID}"
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
JOB_ID = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")
MAX_JSON_BYTES = 16 * 1024 * 1024
MAX_AUDIO_BYTES = 512 * 1024 * 1024
MAX_KEEP_AWAKE = 600
MAX_ATTEMPTS = 3
# Recordings arrive in pieces of about a minute. A piece this long without a single word is more
# likely silent audio (for example the player muted) than a real quiet stretch, so it isn't saved
# and that part is recorded again. Shorter quiet stretches are saved, so they aren't recorded over and over.
SILENT_LIMIT = 45.0
STALE_JOB_SECONDS = 7 * 24 * 3600

jobs: queue.Queue[str] = queue.Queue()


class KeepAwake:
    def __init__(self):
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()

    def hold(self, seconds: int) -> None:
        with self.lock:
            if self.proc and self.proc.poll() is None:
                self.proc.terminate()
            seconds = max(0, min(int(seconds), MAX_KEEP_AWAKE))
            self.proc = subprocess.Popen(["caffeinate", "-i", "-t", str(seconds)]) if seconds > 0 else None


keep_awake = KeepAwake()


def worker() -> None:
    while True:
        job_id = jobs.get()
        try:
            run(job_id)
        except Exception as exc:
            traceback.print_exc()
            store.set_job_status(job_id, "error", error=str(exc))


def joins_across_edge(prev: dict, nxt: dict, edges: list[float]) -> bool:
    if not any(prev["start"] < edge <= nxt["end"] for edge in edges):
        return False
    combined = len(prev["text"]) + 1 + len(nxt["text"])
    return (
        not _ends_sentence(prev["text"])
        and nxt["start"] - prev["end"] < 1.0
        and combined <= MAX_CHARS
        and nxt["end"] - prev["start"] <= 8.0
    )


def quiet_cut(lo: float, hi: float, cues: list[dict]) -> float:
    middle = (lo + hi) / 2
    spans = sorted((c["start"], c["end"]) for c in cues if c["end"] > lo and c["start"] < hi)
    gaps, cursor = [], lo
    for a, b in spans:
        if a > cursor:
            gaps.append((cursor, a))
        cursor = max(cursor, b)
    if cursor < hi:
        gaps.append((cursor, hi))
    best = None
    for a, b in gaps:
        if b - a < 0.1:
            continue
        point = min(max(middle, a + 0.05), b - 0.05)
        if best is None or abs(point - middle) < abs(best - middle):
            best = point
    return middle if best is None else best


def owned_by_new(old_coverage: list, new_coverage: list, cues: list[dict]) -> list[tuple[float, float]]:
    owned = []
    for a, b in new_coverage:
        start, end = a, b
        for x, y in old_coverage:
            lo, hi = max(a, x), min(b, y)
            if hi <= lo:
                continue
            if x <= a and y < b:
                start = max(start, quiet_cut(lo, hi, cues))
            elif x > a and y >= b:
                end = min(end, quiet_cut(lo, hi, cues))
        if end > start:
            owned.append((start, end))
    return owned


def merge(ep: dict, new_cues: list[dict], new_coverage: list) -> dict:
    def mid(c: dict) -> float:
        return (c["start"] + c["end"]) / 2

    old_cues = ep.get("cues", [])
    old_coverage = [tuple(i) for i in ep.get("coverage", [])]
    owned = owned_by_new(old_coverage, [tuple(i) for i in new_coverage], old_cues + new_cues)
    kept = [c for c in old_cues if not coverage.contains(owned, mid(c))]
    added = [c for c in new_cues if coverage.contains(owned, mid(c))]
    edges = [edge for interval in owned for edge in interval]
    cues: list[dict] = []
    for cue in sorted(kept + added, key=lambda c: c["start"]):
        if cues and joins_across_edge(cues[-1], cue, edges):
            prev = cues[-1]
            text = prev["text"].replace("\n", " ") + " " + cue["text"].replace("\n", " ")
            cues[-1] = {"start": prev["start"], "end": cue["end"], "text": _wrap(text)}
        else:
            cues.append(dict(cue))
    for prev, nxt in zip(cues, cues[1:]):
        if prev["end"] > nxt["start"] - 0.05:
            prev["end"] = round(max(prev["start"] + 0.3, nxt["start"] - 0.05), 3)
    cov = coverage.union(old_coverage + [tuple(i) for i in new_coverage])
    return {**ep, "cues": cues, "coverage": cov}


def run(job_id: str) -> None:
    meta = store.job_meta(job_id)
    if meta.get("cancelled"):
        store.remove_job(job_id)
        return
    key, language = meta["key"], meta.get("language", "de")
    store.update_job_meta(job_id, attempts=meta.get("attempts", 0) + 1)
    print(f"[{job_id}] {meta.get('title', '')}", flush=True)
    if meta.get("stopReason"):
        print(f"[{job_id}] recording stopped: {str(meta['stopReason'])[:300]}", flush=True)
    store.set_job_status(job_id, "processing", "separating", 0.0)

    def report(stage: str, fraction: float) -> None:
        store.set_job_status(job_id, "processing", stage, fraction)

    timeline = Timeline(meta.get("samples", []), meta.get("recStart", 0))
    cues, _ = process(str(store.audio_path(job_id)), timeline=timeline, progress=report, language=language)
    new_coverage = meta.get("coverage", [])

    if not cues and coverage.total(new_coverage) > SILENT_LIMIT:
        seconds = coverage.total(new_coverage)
        print(f"[{job_id}] no speech found in {seconds:.0f} s, not saved", flush=True)
        store.remove_job(job_id)
        return

    with store._lock:
        if store.job_meta(job_id).get("cancelled"):
            store.remove_job(job_id)
            return
        ep = merge(store.episode(key, language), [asdict(c) for c in cues], new_coverage)
        ep.update(title=meta.get("title") or ep.get("title", ""), duration=meta.get("duration") or ep.get("duration"))
        store.save_episode(ep, to_srt([Cue(**c) for c in ep["cues"]]))
        store.remove_job(job_id)
    print(f"[{job_id}] done, {len(cues)} subtitles added", flush=True)


rejected: set[str] = set()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _allowed(self) -> bool:
        host = self.headers.get("Host", "")
        origin = self.headers.get("Origin")
        if host in ALLOWED_HOSTS and origin in (None, ALLOWED_ORIGIN):
            return True
        reason = f"host {host!r}" if host not in ALLOWED_HOSTS else f"origin {origin!r}"
        if reason not in rejected:
            rejected.add(reason)
            print(f"Rejected a request from {reason}. Only the Dubtitles extension ({EXTENSION_ID}) is allowed.", flush=True)
        self._send(HTTPStatus.FORBIDDEN, {"error": "forbidden"})
        return False

    def _send(self, code: int, body: dict | list) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self, limit: int = MAX_JSON_BYTES) -> bytes | None:
        length = int(self.headers.get("Content-Length", 0))
        if length > limit:
            self._send(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "too large"})
            self.close_connection = True
            return None
        return self.rfile.read(length)

    def _json(self) -> dict | None:
        body = self._body()
        if body is None:
            return None
        try:
            data = json.loads(body)
        except json.JSONDecodeError:
            data = None
        if not isinstance(data, dict):
            self._send(HTTPStatus.BAD_REQUEST, {"error": "bad request"})
            return None
        return data

    def _episode_id(self) -> tuple[str, str]:
        query = parse_qs(urlparse(self.path).query)
        return query.get("key", [""])[0], query.get("lang", ["de"])[0]

    def do_GET(self):
        if not self._allowed():
            return
        path = urlparse(self.path).path
        if path == "/health":
            return self._send(HTTPStatus.OK, {"ok": True})
        if path == "/library":
            return self._send(HTTPStatus.OK, store.library())
        if path == "/export":
            return self._send(HTTPStatus.OK, store.export_all())
        if path == "/episode":
            key, language = self._episode_id()
            ep = store.episode(key, language)
            pending = store.jobs_for(key, language)
            return self._send(HTTPStatus.OK, {
                "key": key,
                "language": language,
                "coverage": ep.get("coverage", []),
                "cues": ep.get("cues", []),
                "details": {k: v for k, v in store.details(key).items() if k in store.TIME_FIELDS},
                "jobs": [{k: j.get(k) for k in ("state", "stage", "progress", "error")} for j in pending],
                "pendingCoverage": coverage.union(
                    [tuple(i) for j in pending if j.get("state") != "error" for i in j["coverage"]]
                ),
            })
        self._send(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_POST(self):
        if not self._allowed():
            return
        path = urlparse(self.path).path
        if path == "/jobs":
            meta = self._json()
            if meta is None:
                return
            if not isinstance(meta.get("key"), str) or not isinstance(meta.get("samples", []), list):
                return self._send(HTTPStatus.BAD_REQUEST, {"error": "bad request"})
            meta.setdefault("language", "de")
            meta["coverage"] = coverage.from_samples(
                meta.get("samples", []), meta.get("recStart", 0), meta.get("recEnd", 0), meta.get("duration"),
            )
            return self._send(HTTPStatus.OK, {"id": store.create_job(meta)})
        if path == "/details":
            body = self._json()
            if body is None:
                return
            if not isinstance(body.get("key"), str) or not isinstance(body.get("details", {}), dict):
                return self._send(HTTPStatus.BAD_REQUEST, {"error": "bad request"})
            store.save_details(body["key"], body.get("details", {}))
            return self._send(HTTPStatus.OK, {"ok": True})
        if path == "/reveal":
            # Shows the episode's .srt file in Finder. Only episode folders can be opened this way:
            # the request names an episode, never a path.
            body = self._json()
            if body is None:
                return
            if not isinstance(body.get("key"), str) or not isinstance(body.get("language"), str):
                return self._send(HTTPStatus.BAD_REQUEST, {"error": "bad request"})
            srt = store.subtitles_file(body["key"], body["language"])
            if srt is None:
                return self._send(HTTPStatus.NOT_FOUND, {"error": "no subtitles saved for this episode"})
            try:
                subprocess.run(["open", "-R", str(srt)], check=True, timeout=10)
            except (OSError, subprocess.SubprocessError) as exc:
                return self._send(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"couldn't open Finder: {exc}"})
            return self._send(HTTPStatus.OK, {"ok": True})
        if path == "/keepawake":
            body = self._json()
            if body is None:
                return
            try:
                keep_awake.hold(int(body.get("seconds", 0)))
            except (TypeError, ValueError):
                return self._send(HTTPStatus.BAD_REQUEST, {"error": "bad request"})
            return self._send(HTTPStatus.OK, {"ok": True})
        self._send(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_PUT(self):
        if not self._allowed():
            return
        parts = urlparse(self.path).path.strip("/").split("/")
        valid = len(parts) == 3 and parts[0] == "jobs" and parts[2] == "audio" and JOB_ID.match(parts[1])
        if valid and store.job_dir(parts[1]).exists():
            job_id = parts[1]
            audio = self._body(MAX_AUDIO_BYTES)
            if audio is None:
                return
            with store._lock:
                # A retry whose earlier attempt arrived after all: the job is already queued.
                if store.audio_path(job_id).exists():
                    return self._send(HTTPStatus.OK, {"id": job_id})
                tmp = store.audio_path(job_id).with_suffix(".part")
                tmp.write_bytes(audio)
                tmp.replace(store.audio_path(job_id))
                store.set_job_status(job_id, "queued")
            jobs.put(job_id)
            return self._send(HTTPStatus.OK, {"id": job_id})
        self._send(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_DELETE(self):
        if not self._allowed():
            return
        if urlparse(self.path).path == "/episode":
            store.delete_episode(*self._episode_id())
            return self._send(HTTPStatus.OK, {"ok": True})
        self._send(HTTPStatus.NOT_FOUND, {"error": "not found"})


def resume_jobs() -> None:
    now = time.time()
    for job_id in store.all_jobs():
        meta, state = store.job_meta(job_id), store.job_status(job_id).get("state")
        if not store.audio_path(job_id).exists() or meta.get("cancelled"):
            if now - meta.get("created", 0) > 3600 or meta.get("cancelled"):
                store.remove_job(job_id)
            continue
        if state == "error" and now - meta.get("created", 0) > STALE_JOB_SECONDS:
            store.remove_job(job_id)
            continue
        if state == "error" and meta.get("attempts", 0) >= MAX_ATTEMPTS:
            continue
        store.set_job_status(job_id, "queued")
        jobs.put(job_id)


def stop_on_sigterm(signum, frame) -> None:
    raise KeyboardInterrupt


def serve() -> None:
    signal.signal(signal.SIGTERM, stop_on_sigterm)
    store.migrate_old_layout()
    resume_jobs()
    threading.Thread(target=worker, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Dubtitles companion on http://{HOST}:{PORT}", flush=True)
    print(f"  subtitles: {store.DATA}", flush=True)
    print(f"  recordings (temporary): {store.TEMP}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        keep_awake.hold(0)
