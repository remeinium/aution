import { readFile } from 'node:fs/promises'
import { Agent } from 'undici'
import type { Config } from './config.ts'
import type { Segment, Transcript } from './types.ts'
import { PermanentError, ServiceDown, errorText, withKeys } from './util.ts'

type Stt = NonNullable<Config['stt']>
export type Fetch = typeof fetch

/**
 * Node's fetch gives up when the response headers take more than 5 minutes (undici's headersTimeout), and Whisper
 * only answers once the whole recording is transcribed: a 15-minute recording takes longer than that on a CPU. This
 * agent waits as long as the transcription takes; the AbortSignal below is the only limit, and it grows with the file.
 * Same undici major version as Node's own (7), so Node's fetch accepts it as its dispatcher.
 */
const patient = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

const FILLER_ONLY = /^(?:thank you|thanks for watching|thanks|you|bye|okay|\.|,|\s)*$/i

interface VerboseResponse {
  text?: string
  model?: string
  language?: string
  duration?: number
  segments?: Array<{ start: number; end: number; text: string; no_speech_prob?: number; avg_logprob?: number }>
}

const classify = (status: number, message: string) => {
  if (status === 502 || status === 503 || status === 504) return new ServiceDown(message)
  return status === 408 || status === 425 || status === 429 || status >= 500 ? new Error(message) : new PermanentError(message)
}

/**
 * Turns a recording into words, with any OpenAI-compatible `/audio/transcriptions` server (in practice the faster-whisper
 * server that runs next to this one, so the audio never leaves the machine). The text is kept word for word, with timed
 * segments when the server provides them.
 */
export async function transcribe(config: Stt, audioPath: string, mime: string, fetchImpl: Fetch = fetch): Promise<Transcript> {
  return transcribeBytes(config, await readFile(audioPath), audioPath.split('/').pop() ?? 'audio.webm', mime, fetchImpl)
}

/** Long recordings take long to transcribe on a CPU: 15 minutes, plus 2 minutes for every MB. */
export function transcribeTimeoutMs(bytes: number): number {
  return 15 * 60_000 + Math.ceil(bytes / 1048576) * 2 * 60_000
}

/**
 * The same, for audio that is already in memory (the pipeline gets it from storage, which may not be a local file).
 * A `Blob` is sent as it is; bytes are wrapped without copying them.
 */
/** How far a transcription has got, in seconds of audio. `total` is 0 when the recording's length is not known yet. */
export interface SttProgress { state: 'queued' | 'running' | 'done' | 'failed'; done: number; total: number }

const PROGRESS_EVERY_MS = 3000

/**
 * Asks the transcriber how far it has got, every few seconds, while the one long request is in flight. Whisper only
 * answers when the whole recording is done, so this is the only way to see movement. A server that has no such
 * endpoint (a hosted OpenAI-compatible one) answers 404 once and is left alone; any other hiccup is just skipped.
 */
function watchProgress(config: Stt, job: string, onProgress: (progress: SttProgress) => void, fetchImpl: Fetch): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async () => {
    try {
      const response = await withKeys(config.apiKey, key => fetchImpl(`${config.baseUrl}/audio/progress/${encodeURIComponent(job)}`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(5000) }))
      if (response.status === 404 && !stopped) { const body = await response.text().catch(() => ''); if (!body.includes('no such job')) return /* no such endpoint: give up */ }
      if (response.ok) {
        const data = (await response.json()) as Partial<SttProgress>
        if (!stopped && typeof data.done === 'number' && typeof data.total === 'number') onProgress({ state: data.state ?? 'running', done: data.done, total: data.total })
      } else await response.body?.cancel().catch(() => undefined)
    } catch { /* the next tick tries again */ }
    if (!stopped) timer = setTimeout(() => void tick(), PROGRESS_EVERY_MS)
  }
  timer = setTimeout(() => void tick(), 1000)
  return () => { stopped = true; clearTimeout(timer) }
}

export interface TranscribeOptions { /** Names this transcription for progress reports (the note id). */ job?: string; onProgress?: (progress: SttProgress) => void }

export async function transcribeBytes(config: Stt, audio: Uint8Array | Blob, filename: string, mime: string, fetchImpl: Fetch = fetch, options: TranscribeOptions = {}): Promise<Transcript> {
  // 0 (the default) means no limit: the bundled Whisper takes any length. OpenAI's hosted API refuses files over 25 MB,
  // so set STT_MAX_MB=25 there to get a clear message instead of its error.
  const bytes = audio instanceof Blob ? audio.size : audio.byteLength
  if (config.maxMb > 0 && bytes > config.maxMb * 1024 * 1024) {
    throw new PermanentError(`The recording is ${(bytes / 1048576).toFixed(0)} MB, over the ${config.maxMb} MB limit for this transcription service. Use a local transcriber or raise STT_MAX_MB.`)
  }
  const form = new FormData()
  form.append('file', audio instanceof Blob ? audio : new Blob([audio as unknown as ArrayBuffer], { type: mime.split(';')[0] || 'audio/webm' }), filename) // no copy of the recording: a Blob keeps references to the bytes it was given
  form.append('model', config.model)
  form.append('response_format', 'verbose_json')
  form.append('timestamp_granularities[]', 'segment')
  form.append('temperature', '0')
  if (config.language) form.append('language', config.language)
  if (config.prompt) form.append('prompt', config.prompt)

  let response: Response
  const stopWatching = options.job && options.onProgress ? watchProgress(config, options.job, options.onProgress, fetchImpl) : () => undefined
  try {
    response = await withKeys(config.apiKey, key => fetchImpl(`${config.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(options.job ? { 'X-Aution-Job': options.job } : {}) },
      body: form,
      signal: AbortSignal.timeout(transcribeTimeoutMs(bytes)),
      dispatcher: patient,
    } as RequestInit))
  } catch (error) {
    // fetch's own message is only "fetch failed"; the reason (refused, reset, timed out) is in `cause`.
    const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : ''
    throw new ServiceDown(`Transcription service unreachable: ${errorText(error)}${cause}`)
  } finally { stopWatching() }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300)
    throw classify(response.status, `Transcription service answered ${response.status}. ${detail}`.trim())
  }

  const data = (await response.json()) as VerboseResponse
  const segments: Segment[] = (data.segments ?? [])
    // Whisper's own rule for dropping segments it invented over silence.
    .filter(segment => !((segment.no_speech_prob ?? 0) > 0.6 && (segment.avg_logprob ?? 0) < -1))
    .map(segment => ({ start: Number(segment.start), end: Number(segment.end), text: String(segment.text).trim() }))
    .filter(segment => segment.text)
  const body = (segments.length ? segments.map(segment => segment.text).join(' ') : String(data.text ?? '')).trim()
  return {
    text: body,
    language: data.language ?? null,
    durationSec: typeof data.duration === 'number' ? data.duration : null,
    // A self-hosted server reports the model it really loaded, which is what the note should say it was transcribed by.
    model: typeof data.model === 'string' && data.model ? data.model : config.model,
    segments,
    suspectedSilence: body.length === 0 || FILLER_ONLY.test(body),
    createdAt: new Date().toISOString(),
  }
}
