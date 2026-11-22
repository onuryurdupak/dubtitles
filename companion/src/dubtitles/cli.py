import argparse
import sys
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(prog="dubtitles")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("serve", help="run the companion server for the browser extension")
    f = sub.add_parser("file", help="make subtitles for a local audio or video file")
    f.add_argument("path")
    f.add_argument("-o", "--output", help="output .srt path (default: next to the input)")
    f.add_argument("-l", "--language", default="de", help="spoken language code, e.g. de, en, es (default: de)")
    f.add_argument("-c", "--context", default="", help="show title and character names")
    f.add_argument("--no-isolate", action="store_true", help="skip separating voices from music")
    args = parser.parse_args()

    if args.command in (None, "serve"):
        from .server import serve
        serve()
        return

    from .cues import to_srt
    from .pipeline import process

    def report(stage: str, fraction: float) -> None:
        print(f"\r{stage} {fraction:4.0%}", end="", file=sys.stderr, flush=True)

    cues, _ = process(args.path, args.context, isolate=not args.no_isolate, progress=report, language=args.language)
    out = Path(args.output) if args.output else Path(args.path).with_suffix(f".{args.language}.srt")
    out.write_text(to_srt(cues))
    print(f"\n{len(cues)} subtitles -> {out}", file=sys.stderr)
