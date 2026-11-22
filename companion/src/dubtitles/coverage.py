Interval = tuple[float, float]

JOIN_GAP = 1.0


def union(intervals: list[Interval], gap: float = JOIN_GAP) -> list[Interval]:
    merged: list[list[float]] = []
    for a, b in sorted((a, b) for a, b in intervals if b > a):
        if merged and a <= merged[-1][1] + gap:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [(round(a, 3), round(b, 3)) for a, b in merged]


def total(intervals: list[Interval]) -> float:
    return sum(b - a for a, b in intervals)


def contains(intervals: list[Interval], t: float) -> bool:
    return any(a <= t <= b for a, b in intervals)


def from_samples(samples: list[dict], rec_start: float, rec_end: float, duration: float | None = None) -> list[Interval]:
    ordered = sorted(samples, key=lambda s: s["w"])
    played = []
    for i, s in enumerate(ordered):
        if not s["p"]:
            continue
        rate = s.get("r", 1.0)
        until = ordered[i + 1]["w"] if i + 1 < len(ordered) else rec_end
        a, b = max(s["w"], rec_start), min(until, rec_end)
        if b <= a:
            continue
        start = max(0.0, s["t"] + (a - s["w"]) / 1000.0 * rate)
        end = s["t"] + (b - s["w"]) / 1000.0 * rate
        if duration:
            end = min(end, duration)
        played.append((start, end))
    return union(played)
