"""Streams a recording out of a file as bounded chunks of 16 kHz mono float32 audio.

Why: faster-whisper decodes the *whole* file into one array and computes its spectrogram in one go. For a
multi-hour recording that is several gigabytes of RAM, which gets the container killed (and with it every other
recording waiting behind it). Here the file is decoded as a stream and handed over a few minutes at a time, so
memory is bounded by the chunk size, however long the recording is.

Chunks are cut at the quietest moment near the target length, so a word is very unlikely to be split in two.
"""
from __future__ import annotations

from collections.abc import Iterator

import av
import numpy as np

SAMPLE_RATE = 16_000
FRAME = SAMPLE_RATE // 10  # 100 ms: the resolution used to find a quiet place to cut


def probe_seconds(path: str) -> float:
    """Length of the recording from its header, or 0.0 when the container does not say."""
    try:
        with av.open(path) as container:
            return float(container.duration) / 1_000_000 if container.duration else 0.0
    except Exception:
        return 0.0


def quietest_cut(audio: np.ndarray, start: int, end: int) -> int:
    """Sample index in [start, end) at the centre of the quietest 100 ms frame (lowest energy)."""
    window = audio[start:end]
    frames = len(window) // FRAME
    if frames < 2:
        return end
    energy = np.square(window[: frames * FRAME].reshape(frames, FRAME), dtype=np.float64).mean(axis=1)
    return start + int(np.argmin(energy)) * FRAME + FRAME // 2


def iter_chunks(path: str, chunk_seconds: float = 600.0, search_seconds: float = 30.0) -> Iterator[tuple[float, np.ndarray]]:
    """Yields (start_offset_seconds, samples). Each chunk is chunk_seconds long, plus up to search_seconds
    where the cut moves to the quietest spot. Memory use is about (chunk + search) * 64 KB per second."""
    target = int(chunk_seconds * SAMPLE_RATE)
    reach = target + int(search_seconds * SAMPLE_RATE)
    pending: list[np.ndarray] = []
    held = 0
    emitted = 0  # samples already yielded: gives each chunk its offset in the recording

    def drain(final: bool) -> Iterator[tuple[float, np.ndarray]]:
        nonlocal pending, held, emitted
        while held >= reach or (final and held > 0):
            joined = pending[0] if len(pending) == 1 else np.concatenate(pending)
            cut = held if (final and held < reach) else quietest_cut(joined, target, reach)
            yield emitted / SAMPLE_RATE, joined[:cut]
            emitted += cut
            rest = joined[cut:]
            pending, held = ([rest] if len(rest) else []), len(rest)

    with av.open(path) as container:
        if not container.streams.audio:
            raise ValueError("no audio stream in the file")
        resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
        for frame in container.decode(audio=0):
            for out in resampler.resample(frame):
                block = out.to_ndarray().reshape(-1).astype(np.float32, copy=False)
                pending.append(block)
                held += len(block)
            yield from drain(final=False)
        for out in resampler.resample(None) or []:
            block = out.to_ndarray().reshape(-1).astype(np.float32, copy=False)
            pending.append(block)
            held += len(block)
    yield from drain(final=True)
