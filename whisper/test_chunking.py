"""Run with: python -m unittest test_chunking   (needs av and numpy, which the whisper image has)."""
import os
import tempfile
import unittest
import wave

import numpy as np

from chunking import SAMPLE_RATE, iter_chunks, probe_seconds, quietest_cut


def write_wav(path: str, samples: np.ndarray, rate: int = SAMPLE_RATE) -> None:
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())


def speech(seconds: float, rate: int = SAMPLE_RATE) -> np.ndarray:
    t = np.arange(int(seconds * rate)) / rate
    return (0.5 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


class Chunking(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "a.wav")

    def tearDown(self):
        self.dir.cleanup()

    def test_quietest_cut_picks_the_silent_frame(self):
        audio = speech(10)
        audio[int(6.0 * SAMPLE_RATE): int(6.5 * SAMPLE_RATE)] = 0
        cut = quietest_cut(audio, 4 * SAMPLE_RATE, 9 * SAMPLE_RATE) / SAMPLE_RATE
        self.assertTrue(6.0 <= cut <= 6.5, cut)

    def test_short_file_is_one_chunk(self):
        write_wav(self.path, speech(5))
        chunks = list(iter_chunks(self.path, 60, 20))
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0][0], 0)
        self.assertAlmostEqual(len(chunks[0][1]) / SAMPLE_RATE, 5, places=1)

    def test_long_file_is_cut_in_the_quiet_gap_and_nothing_is_lost(self):
        audio = np.concatenate([speech(70), np.zeros(SAMPLE_RATE), speech(100)])  # 1 s of silence at 70 s
        write_wav(self.path, audio)
        chunks = list(iter_chunks(self.path, 60, 20))
        self.assertGreater(len(chunks), 1)
        # contiguous: each chunk starts exactly where the previous one ended, and every sample is accounted for
        position = 0.0
        for offset, samples in chunks:
            self.assertAlmostEqual(offset, position, places=3)
            position += len(samples) / SAMPLE_RATE
        self.assertAlmostEqual(position, 171, delta=0.1)
        first_cut = len(chunks[0][1]) / SAMPLE_RATE
        self.assertTrue(70 <= first_cut <= 71, first_cut)  # inside the silence, not mid-word
        for _, samples in chunks:
            self.assertLessEqual(len(samples) / SAMPLE_RATE, 80.5)  # memory is bounded by chunk + search window

    def test_other_sample_rates_are_resampled(self):
        write_wav(self.path, speech(10, 44100), 44100)
        total = sum(len(s) for _, s in iter_chunks(self.path, 60, 20))
        self.assertAlmostEqual(total / SAMPLE_RATE, 10, delta=0.1)

    def test_probe_reads_the_length_and_shrugs_at_junk(self):
        write_wav(self.path, speech(5))
        self.assertAlmostEqual(probe_seconds(self.path), 5, places=1)
        with open(self.path, "wb") as f:
            f.write(b"not audio")
        self.assertEqual(probe_seconds(self.path), 0.0)

    def test_a_file_with_no_audio_is_refused(self):
        with open(self.path, "wb") as f:
            f.write(b"not audio at all")
        with self.assertRaises(Exception):
            list(iter_chunks(self.path))


if __name__ == "__main__":
    unittest.main()
