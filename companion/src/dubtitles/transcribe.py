import re
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np

from .audio import WHISPER_RATE

WHISPER_MODEL = "mlx-community/whisper-large-v3-mlx"
DEFAULT_LANGUAGE = "de"

FRAME = WHISPER_RATE // 50
MAX_CHUNK = 28.0
MERGE_GAP = 0.5
PAD = 0.25

HALLUCINATIONS = [
    re.compile(p, re.IGNORECASE)
    for p in [
        r"untertitel(ung)?\b.*\b(zdf|ard|wdr|ndr|swr|mdr|br|funk|amara|auftrag)",
        r"\b(zdf|ard|wdr|ndr|swr|mdr)\b.*\b(19|20)\d\d\b",
        r"amara\.org",
        r"vielen dank (fürs|für's|für das|für ihr|für eure) zuschauen",
        r"danke (fürs|für's) zuschauen",
        r"thanks? (you )?for watching",
        r"please subscribe",
        r"sous-titr(es|age) (réalisés )?(par|de)",
        r"subt[ií]tulos (realizados )?por",
        r"izlediğiniz için teşekkürler",
        r"\bcopyright\b",
        r"^\W*$",
        r"^\s*[\[\(\*♪].*[\]\)\*♪]\s*$",
        r"♪",
    ]
]


@dataclass
class Word:
    text: str
    start: float
    end: float


def _frame_db(audio: np.ndarray) -> np.ndarray:
    n = len(audio) // FRAME
    frames = audio[: n * FRAME].reshape(n, FRAME)
    rms = np.sqrt((frames.astype(np.float64) ** 2).mean(axis=1))
    return 20 * np.log10(rms + 1e-10)


def _speech_regions(db: np.ndarray) -> list[tuple[int, int]]:
    if not len(db):
        return []
    threshold = float(np.clip(np.percentile(db, 95) - 30, -60, -40))
    voiced = db > threshold
    regions, start = [], None
    for i, v in enumerate(voiced):
        if v and start is None:
            start = i
        elif not v and start is not None:
            regions.append((start, i))
            start = None
    if start is not None:
        regions.append((start, len(voiced)))

    gap = int(MERGE_GAP * 50)
    merged: list[list[int]] = []
    for s, e in regions:
        if merged and s - merged[-1][1] <= gap:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged if e - s >= 5]


def _chunks(audio: np.ndarray) -> list[tuple[int, int]]:
    db = _frame_db(audio)
    max_frames = int(MAX_CHUNK * 50)
    pad = int(PAD * 50)

    pieces: list[tuple[int, int]] = []
    for s, e in _speech_regions(db):
        while e - s > max_frames:
            lo, hi = s + max_frames // 2, s + max_frames
            cut = lo + int(np.argmin(db[lo:hi]))
            pieces.append((s, cut))
            s = cut
        pieces.append((s, e))

    chunks: list[list[int]] = []
    for s, e in pieces:
        if chunks and e - chunks[-1][0] <= max_frames:
            chunks[-1][1] = e
        else:
            chunks.append([s, e])

    total = len(db)
    return [(max(0, s - pad) * FRAME, min(total, e + pad) * FRAME) for s, e in chunks]


def _normalize(text: str) -> str:
    return re.sub(r"\W+", " ", text.lower()).strip()


def _is_hallucination(text: str, context: str) -> bool:
    if any(p.search(text.strip()) for p in HALLUCINATIONS):
        return True
    norm = _normalize(text)
    return bool(context) and bool(norm) and norm in _normalize(context)


def _clamp(word: Word) -> Word:
    longest = 0.35 + 0.09 * len(word.text.strip())
    if word.end - word.start > longest:
        return Word(word.text, word.end - longest, word.end)
    return word


def transcribe(
    audio: np.ndarray,
    context: str = "",
    progress: Callable[[float], None] | None = None,
    language: str = DEFAULT_LANGUAGE,
) -> list[Word]:
    import mlx_whisper

    prompt = context.strip() or None
    words: list[Word] = []
    chunks = _chunks(audio)
    for n, (start, end) in enumerate(chunks, 1):
        offset = start / WHISPER_RATE
        result = mlx_whisper.transcribe(
            audio[start:end],
            path_or_hf_repo=WHISPER_MODEL,
            language=language,
            word_timestamps=True,
            condition_on_previous_text=False,
            initial_prompt=prompt,
            hallucination_silence_threshold=2.0,
            verbose=None,
        )
        for segment in result["segments"]:
            if _is_hallucination(segment["text"], context):
                continue
            for w in segment.get("words", []):
                if w["word"].strip():
                    words.append(_clamp(Word(w["word"], w["start"] + offset, w["end"] + offset)))
        if progress:
            progress(n / len(chunks))
    return words
