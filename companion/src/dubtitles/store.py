import hashlib
import json
import os
import shutil
import tempfile
import threading
import time
import uuid
from pathlib import Path

from . import coverage

DATA = Path(os.environ.get("DUBTITLES_HOME", Path.home() / "Library/Application Support/dubtitles"))
TEMP = Path(os.environ.get("DUBTITLES_TMP", Path(tempfile.gettempdir()) / "dubtitles"))
EPISODES = DATA / "episodes"
DETAILS = DATA / "details"
DETAIL_FIELDS = ("show", "season", "episode", "episodeTitle", "pageTitle", "playStart", "playEnd", "playEndFrom")
# The playable part of the video's timeline, as the player reports it (see playable_span).
TIME_FIELDS = ("playStart", "playEnd")
# Where the range came from: the player's progress bar, which knows the whole episode, or the part
# of the video loaded so far, which can end too early.
FROM_BAR = "progress bar"
JOBS = TEMP / "jobs"

_lock = threading.RLock()


def _read(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def _folders(parent: Path) -> list[Path]:
    return [d for d in parent.iterdir() if d.is_dir() and not d.name.startswith(".")] if parent.is_dir() else []


def _write(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.replace(path)


def _episode_dir(key: str, language: str) -> Path:
    return EPISODES / hashlib.sha1(f"{key}|{language}".encode()).hexdigest()[:16]


def episode(key: str, language: str) -> dict:
    return _read(_episode_dir(key, language) / "episode.json", {"key": key, "language": language, "coverage": [], "cues": []})


def subtitles_file(key: str, language: str) -> Path | None:
    """The episode's saved .srt file, or None if nothing is saved for it."""
    path = _episode_dir(key, language) / "subtitles.srt"
    return path if path.is_file() else None


def save_episode(ep: dict, srt: str) -> None:
    folder = _episode_dir(ep["key"], ep["language"])
    _write(folder / "episode.json", ep)
    (folder / "subtitles.srt").write_text(srt)


def delete_episode(key: str, language: str) -> None:
    with _lock:
        shutil.rmtree(_episode_dir(key, language), ignore_errors=True)
        for job_id in all_jobs():
            meta = job_meta(job_id)
            if meta.get("key") == key and meta.get("language") == language and not meta.get("cancelled"):
                meta["cancelled"] = True
                _write(job_dir(job_id) / "meta.json", meta)
                if job_status(job_id).get("state") != "processing":
                    remove_job(job_id)


def _details_path(key: str) -> Path:
    return DETAILS / (hashlib.sha1(key.encode()).hexdigest()[:16] + ".json")


def details(key: str) -> dict:
    return _read(_details_path(key), {})


def save_details(key: str, found: dict) -> None:
    with _lock:
        current = details(key)
        merged = {**current, "key": key}
        from_bar = found.get("playEndFrom") == FROM_BAR
        if current.get("playEndFrom") == FROM_BAR and not from_bar:
            # A range from the progress bar is the real one, so a guess from the loaded part can't replace it.
            found = {k: v for k, v in found.items() if k not in (*TIME_FIELDS, "playEndFrom")}
        for field in DETAIL_FIELDS:
            value = found.get(field)
            if field in ("season", "episode"):
                if isinstance(value, int) and 0 <= value < 1000:
                    merged[field] = value
            elif field in TIME_FIELDS:
                if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value < 100000:
                    value = round(float(value), 1)
                    # Some players (Disney+) report only the part loaded so far as playable, so a later
                    # visit can report less than an earlier one. Keep the widest range seen.
                    old = current.get(field)
                    if isinstance(old, (int, float)) and not from_bar:
                        value = max(old, value) if field == "playEnd" else min(old, value)
                    merged[field] = value
            elif isinstance(value, str) and value.strip():
                merged[field] = value.strip()[:300]
        if merged != current:
            _write(_details_path(key), merged)


def playable_span(ep: dict, found: dict) -> tuple[float, float] | None:
    """The part of the timeline a percentage is measured against.

    That's the playable range the player reported if there is one, otherwise the whole video.
    Disney+ reports no length and only the part loaded so far as playable, so the range can end
    too early. The video is at least as long as the furthest point recorded, so the end is never
    before that.
    """
    reach = max((float(b) for _, b in ep.get("coverage", [])), default=0.0)
    start, end = found.get("playStart"), found.get("playEnd")
    if isinstance(start, (int, float)) and isinstance(end, (int, float)) and end - start >= 60:
        return float(start), max(float(end), reach)
    if ep.get("duration"):
        return 0.0, max(float(ep["duration"]), reach)
    return (0.0, reach) if reach >= 60 else None


def covered_in(intervals: list, span: tuple[float, float] | None) -> float:
    if not span:
        return sum(b - a for a, b in intervals)
    return sum(max(0.0, min(b, span[1]) - max(a, span[0])) for a, b in intervals)


def library() -> list[dict]:
    entries = []
    for folder in _folders(EPISODES):
        ep = _read(folder / "episode.json", None)
        if not ep or not ep.get("cues"):
            continue
        found = details(ep["key"])
        span = playable_span(ep, found)
        entries.append({
            "key": ep["key"],
            "language": ep.get("language", "de"),
            "title": ep.get("title", ""),
            "duration": round(span[1] - span[0], 1) if span else None,
            "covered": round(covered_in(ep.get("coverage", []), span), 1),
            "lines": len(ep["cues"]),
            "updated": (folder / "episode.json").stat().st_mtime,
            "details": found,
        })
    return entries


def export_all() -> list[dict]:
    out = []
    for folder in _folders(EPISODES):
        ep = _read(folder / "episode.json", None)
        if ep and ep.get("cues"):
            out.append({
                "key": ep["key"],
                "language": ep.get("language", "de"),
                "title": ep.get("title", ""),
                "duration": ep.get("duration"),
                "coverage": ep.get("coverage", []),
                "cues": ep["cues"],
                "details": {k: v for k, v in details(ep["key"]).items() if k != "key"},
            })
    return out


def job_dir(job_id: str) -> Path:
    return JOBS / job_id


def audio_path(job_id: str) -> Path:
    return job_dir(job_id) / "audio.webm"


def create_job(meta: dict) -> str:
    job_id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    _write(job_dir(job_id) / "meta.json", {**meta, "created": time.time(), "attempts": 0})
    set_job_status(job_id, "uploading")
    return job_id


def job_meta(job_id: str) -> dict:
    return _read(job_dir(job_id) / "meta.json", {})


def update_job_meta(job_id: str, **changes) -> None:
    with _lock:
        _write(job_dir(job_id) / "meta.json", {**job_meta(job_id), **changes})


def job_status(job_id: str) -> dict:
    return _read(job_dir(job_id) / "status.json", {})


def set_job_status(job_id: str, state: str, stage: str = "", progress: float = 0.0, error: str = "") -> None:
    _write(job_dir(job_id) / "status.json", {
        "state": state, "stage": stage, "progress": round(progress, 3), "error": error, "updated": time.time(),
    })


def remove_job(job_id: str) -> None:
    shutil.rmtree(job_dir(job_id), ignore_errors=True)


def all_jobs() -> list[str]:
    return sorted(d.name for d in _folders(JOBS))


# The extension retries an audio upload for about 5 minutes. A job still without audio after this
# long won't get any, so it no longer counts as waiting and that part can be recorded again.
ABANDONED_UPLOAD_SECONDS = 600


def jobs_for(key: str, language: str) -> list[dict]:
    found = []
    now = time.time()
    for job_id in all_jobs():
        meta = job_meta(job_id)
        if meta.get("key") != key or meta.get("language") != language or meta.get("cancelled"):
            continue
        if not audio_path(job_id).exists() and now - meta.get("created", now) > ABANDONED_UPLOAD_SECONDS:
            continue
        found.append({"id": job_id, "coverage": meta.get("coverage", []), **job_status(job_id)})
    return found


def _audio_seconds(path: Path) -> float:
    from .audio import decode
    return decode(str(path), 8000, 1).shape[1] / 8000


def migrate_old_layout() -> None:
    index_path, recordings = DATA / "index.json", DATA / "recordings"
    index = _read(index_path, {})
    for key, rec_id in index.items():
        folder = recordings / rec_id
        cues = _read(folder / "cues.json", [])
        meta = _read(folder / "meta.json", {})
        if not cues or not (folder / "audio.webm").exists():
            continue
        rec_end = meta.get("recStart", 0) + _audio_seconds(folder / "audio.webm") * 1000
        cov = coverage.from_samples(meta.get("samples", []), meta.get("recStart", 0), rec_end)
        ep = {"key": key, "language": "de", "title": meta.get("title", ""), "duration": None, "coverage": cov, "cues": cues}
        _write(_episode_dir(key, "de") / "episode.json", ep)
        if (folder / "subtitles.srt").exists():
            shutil.copy(folder / "subtitles.srt", _episode_dir(key, "de") / "subtitles.srt")
    shutil.rmtree(recordings, ignore_errors=True)
    index_path.unlink(missing_ok=True)
