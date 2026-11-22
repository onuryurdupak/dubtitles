import bisect
from dataclasses import dataclass

from .transcribe import Word

MAX_LINE = 42
MAX_CHARS = 2 * MAX_LINE
MAX_DURATION = 7.0
PAUSE_BREAK = 0.6
MIN_DURATION = 1.0
LINGER = 0.5
MIN_SPACING = 0.08

ABBREVIATIONS = {"dr.", "hr.", "fr.", "prof.", "st.", "nr.", "bzw.", "usw.", "z.b.", "ca.", "evtl.", "ggf.", "mr.", "mrs."}
SENTENCE_END = (".", "?", "!", "…")
CLOSERS = "\"'»«“”‘’)]"
DASHES = ("-", "–", "—")


@dataclass
class Cue:
    start: float
    end: float
    text: str


class Timeline:
    def __init__(self, samples: list[dict], rec_start: float):
        self.samples = sorted(samples, key=lambda s: s["w"])
        self.walls = [s["w"] for s in self.samples]
        self.rec_start = rec_start

    def media_time(self, audio_time: float) -> float | None:
        if not self.samples:
            return None
        wall = self.rec_start + audio_time * 1000.0
        i = bisect.bisect_right(self.walls, wall) - 1
        sample = self.samples[max(i, 0)]
        if not sample["p"]:
            return None
        return sample["t"] + (wall - sample["w"]) / 1000.0 * sample.get("r", 1.0)


def map_words(words: list[Word], timeline: Timeline) -> list[Word]:
    mapped = []
    for w in words:
        start, end = timeline.media_time(w.start), timeline.media_time(w.end)
        if start is None or end is None or start < 0 or end < start or end - start > 5.0:
            continue
        mapped.append(Word(w.text, start, end))
    mapped.sort(key=lambda w: w.start)
    return mapped


def _ends_sentence(text: str) -> bool:
    t = text.strip().rstrip(CLOSERS)
    if not t.endswith(SENTENCE_END):
        return False
    if t.lower() in ABBREVIATIONS:
        return False
    return not (t.endswith(".") and t[:-1].isdigit())


def _join(words: list[Word]) -> str:
    return "".join(w.text for w in words).strip()


def _wrap(text: str) -> str:
    if len(text) <= MAX_LINE:
        return text
    best, best_score = None, None
    for i, ch in enumerate(text):
        if ch != " ":
            continue
        left, right = text[:i].rstrip(), text[i + 1:].lstrip()
        score = abs(len(left) - len(right))
        if left.endswith((",", ".", "?", "!", ":", ";", "…")):
            score -= 12
        if max(len(left), len(right)) > MAX_LINE:
            score += 100
        if best_score is None or score < best_score:
            best, best_score = (left, right), score
    return "\n".join(best) if best else text


def _split_long(words: list[Word]) -> tuple[list[Word], list[Word]]:
    for i in range(len(words) - 2, 0, -1):
        if words[i].text.strip().endswith((",", ";", ":")) and len(_join(words[: i + 1])) >= MAX_CHARS // 3:
            return words[: i + 1], words[i + 1:]
    return words[:-1], words[-1:]


def build_cues(words: list[Word]) -> list[Cue]:
    groups: list[list[Word]] = []
    current: list[Word] = []

    for w in words:
        if current:
            starts_turn = w.text.strip().startswith(DASHES)
            pause = w.start - current[-1].end > PAUSE_BREAK
            too_long = len(_join(current + [w])) > MAX_CHARS or w.end - current[0].start > MAX_DURATION
            if starts_turn or pause or _ends_sentence(current[-1].text):
                groups.append(current)
                current = []
            elif too_long:
                head, current = _split_long(current)
                groups.append(head)
        current.append(w)
    if current:
        groups.append(current)

    cues = []
    for g in groups:
        text = _join(g).lstrip("".join(DASHES)).strip()
        if text:
            cues.append(Cue(g[0].start, g[-1].end, _wrap(text)))

    for i, cue in enumerate(cues):
        limit = cues[i + 1].start - MIN_SPACING if i + 1 < len(cues) else cue.end + LINGER
        target = max(cue.end + LINGER, cue.start + MIN_DURATION)
        cue.end = max(cue.end, min(target, limit))
    for cue in cues:
        cue.start, cue.end = round(cue.start, 3), round(cue.end, 3)
    return cues


def _stamp(seconds: float) -> str:
    ms = max(0, round(seconds * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"


def to_srt(cues: list[Cue]) -> str:
    blocks = [f"{i}\n{_stamp(c.start)} --> {_stamp(c.end)}\n{c.text}\n" for i, c in enumerate(cues, 1)]
    return "\n".join(blocks)
