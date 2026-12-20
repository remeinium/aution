"""A small local speech-to-text server with the OpenAI transcription API shape.

    POST /v1/audio/transcriptions   multipart: file, model, language, prompt, response_format, temperature
    GET  /health

Runs faster-whisper on CPU. The aution server talks to it over the private compose network, so audio never
leaves your machine. Nothing here is published to the internet.
"""
import os
import tempfile
import threading
import time
from collections import OrderedDict

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import PlainTextResponse
from faster_whisper import WhisperModel

from chunking import iter_chunks, probe_seconds

MODEL = os.environ.get("WHISPER_MODEL") or "small.en"
THREADS = int(os.environ.get("WHISPER_THREADS") or os.cpu_count() or 4)
COMPUTE = os.environ.get("WHISPER_COMPUTE") or "int8"
API_KEY = os.environ.get("WHISPER_API_KEY", "")
MAX_BYTES = int(os.environ.get("WHISPER_MAX_MB", "1024")) * 1024 * 1024
# Recordings are transcribed this many seconds at a time, so memory does not grow with their length.
CHUNK_SECONDS = float(os.environ.get("WHISPER_CHUNK_SECONDS") or 600)

started = time.time()
model = WhisperModel(MODEL, device="cpu", compute_type=COMPUTE, cpu_threads=THREADS, download_root=os.environ.get("WHISPER_CACHE", "/models"))
lock = threading.Lock()  # the CPU is the bottleneck: one recording at a time

# What the recording being transcribed has got through, for GET /v1/audio/progress/<job>. Only the latest few jobs are kept.
jobs: "OrderedDict[str, dict]" = OrderedDict()
JOBS_KEPT = 32


def track(job: str) -> dict:
    jobs[job] = {"state": "queued", "done": 0.0, "total": 0.0}
    while len(jobs) > JOBS_KEPT:
        jobs.popitem(last=False)
    return jobs[job]
app = FastAPI(title="whisper")


def authorize(authorization: str = Header(default="")) -> None:
    if API_KEY and authorization != f"Bearer {API_KEY}":
        raise HTTPException(status_code=401, detail="unauthorized")


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL, "threads": THREADS, "compute": COMPUTE, "uptime": round(time.time() - started)}


def run(path: str, language: str | None, prompt: str | None, temperature: float, progress: dict | None = None):
    """Transcribes a file a chunk at a time. Returns (segments with times from the start of the recording, language, seconds)."""
    rows: list[dict] = []
    samples = 0
    if progress is not None:
        progress.update(state="running", total=probe_seconds(path))
    for offset, audio in iter_chunks(path, CHUNK_SECONDS):
        segments, info = model.transcribe(
            audio,
            language=language,
            initial_prompt=prompt,
            temperature=temperature,
            beam_size=5,
            vad_filter=True,  # skip silence instead of inventing words over it
            condition_on_previous_text=False,  # stops one bad stretch from derailing the rest
        )
        language = language or info.language  # decide once, on the first chunk, so the whole recording agrees
        for s in segments:
            if progress is not None:
                progress["done"] = max(progress["done"], offset + s.end)  # segments arrive as they are decoded, so this moves within a chunk too
            rows.append({"id": len(rows), "start": round(offset + s.start, 2), "end": round(offset + s.end, 2), "text": s.text, "avg_logprob": s.avg_logprob, "no_speech_prob": s.no_speech_prob})
        samples += len(audio)
        print(f"transcribed {samples / 16000 / 60:.0f} min so far", flush=True)
    if samples == 0:
        raise ValueError("the file has no audio")
    if progress is not None:
        progress.update(state="done", done=samples / 16000, total=samples / 16000)
    return rows, language or "", samples / 16000


@app.get("/v1/audio/progress/{job}", dependencies=[Depends(authorize)])
def progress(job: str):
    """How far a transcription has got: {state: queued|running|done, done, total} in seconds of audio. 404 if unknown."""
    found = jobs.get(job)
    if found is None:
        raise HTTPException(status_code=404, detail="no such job")
    return dict(found)


@app.post("/v1/audio/transcriptions", dependencies=[Depends(authorize)])
def transcribe(
    file: UploadFile = File(...),
    model_name: str = Form("", alias="model"),  # accepted for compatibility; the loaded model is always used
    language: str = Form(""),
    prompt: str = Form(""),
    response_format: str = Form("json"),
    temperature: float = Form(0.0),
    x_aution_job: str = Header(default=""),
):
    with tempfile.NamedTemporaryFile(suffix=os.path.splitext(file.filename or "")[1] or ".audio") as upload:
        size = 0
        while chunk := file.file.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_BYTES:
                raise HTTPException(status_code=413, detail="file too large")
            upload.write(chunk)
        upload.flush()
        if size == 0:
            raise HTTPException(status_code=400, detail="empty file")
        progress = None
        try:
            progress = track(x_aution_job[:64]) if x_aution_job else None
            with lock:
                rows, language, duration = run(upload.name, language or None, prompt or None, temperature, progress)
        except MemoryError:  # the service is short of memory right now: tell the caller to try again, not that the file is bad
            raise HTTPException(status_code=503, detail="out of memory, try again later")
        except Exception as error:  # undecodable audio is the caller's problem, not a server fault
            raise HTTPException(status_code=422, detail=f"could not read the audio: {error}")
        finally:
            if progress is not None and progress["state"] != "done":
                progress["state"] = "failed"
    text = " ".join(row["text"].strip() for row in rows).strip()
    if response_format == "text":
        return PlainTextResponse(text)
    body = {"text": text}
    if response_format == "verbose_json":
        body |= {"task": "transcribe", "language": language, "duration": round(duration, 2), "model": MODEL, "segments": rows}
    return body
