from collections.abc import Callable

from .audio import isolate_vocals, load_plain
from .cues import Cue, Timeline, build_cues, map_words
from .transcribe import DEFAULT_LANGUAGE, Word, transcribe

Progress = Callable[[str, float], None]


def process(
    path: str,
    context: str = "",
    timeline: Timeline | None = None,
    isolate: bool = True,
    progress: Progress | None = None,
    language: str = DEFAULT_LANGUAGE,
) -> tuple[list[Cue], list[Word]]:
    report = progress or (lambda stage, fraction: None)

    report("separating", 0.0)
    if isolate:
        audio = isolate_vocals(path, lambda f: report("separating", f))
    else:
        audio = load_plain(path)

    report("transcribing", 0.0)
    words = transcribe(audio, context, lambda f: report("transcribing", f), language)
    if timeline is not None:
        words = map_words(words, timeline)
    return build_cues(words), words
