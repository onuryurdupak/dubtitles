import subprocess
from collections.abc import Callable

import numpy as np
import torch

DEMUCS_MODEL = "htdemucs"
WHISPER_RATE = 16000


def decode(path: str, rate: int, channels: int) -> np.ndarray:
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", path, "-f", "f32le", "-acodec", "pcm_f32le",
        "-ac", str(channels), "-ar", str(rate), "-",
    ]
    out = subprocess.run(cmd, capture_output=True, check=True).stdout
    return np.frombuffer(out, dtype=np.float32).reshape(-1, channels).T.copy()


def _device() -> str:
    return "mps" if torch.backends.mps.is_available() else "cpu"


_model = None


def _demucs():
    global _model
    if _model is None:
        from demucs.pretrained import get_model
        _model = get_model(DEMUCS_MODEL)
        _model.eval()
    return _model


def isolate_vocals(
    path: str,
    progress: Callable[[float], None] | None = None,
    chunk_seconds: float = 60.0,
    pad_seconds: float = 3.0,
) -> np.ndarray:
    from demucs.apply import apply_model
    import julius

    model = _demucs()
    rate = model.samplerate
    mix = torch.from_numpy(decode(path, rate, model.audio_channels))
    ref = mix.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    mix = (mix - mean) / std

    vocals_index = model.sources.index("vocals")
    total = mix.shape[1]
    chunk, pad = int(chunk_seconds * rate), int(pad_seconds * rate)
    device = _device()
    parts = []
    for start in range(0, total, chunk):
        end = min(start + chunk, total)
        lo, hi = max(0, start - pad), min(total, end + pad)
        with torch.no_grad():
            out = apply_model(model, mix[None, :, lo:hi], device=device, split=True, overlap=0.25)
        vocals = out[0, vocals_index].mean(0) * std + mean
        parts.append(vocals[start - lo:start - lo + (end - start)].cpu())
        if progress:
            progress(end / total)

    vocals = torch.cat(parts)
    resampled = julius.resample_frac(vocals, rate, WHISPER_RATE)
    return resampled.numpy().astype(np.float32)


def load_plain(path: str) -> np.ndarray:
    return decode(path, WHISPER_RATE, 1)[0]
