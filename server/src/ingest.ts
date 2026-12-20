import busboy from 'busboy'
import type { Request, Response } from 'express'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Config } from './config.ts'
import type { Store } from './store.ts'
import type { NoteMeta } from './types.ts'
import { UUID } from './util.ts'

const EXTENSIONS: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/aac': 'aac', 'audio/flac': 'flac' }
/** No size limit unless MAX_UPLOAD_MB is set (a positive number of MB): a recording is never refused for being long. */
const MAX_MB = Number(process.env.MAX_UPLOAD_MB ?? 0)
const MAX_BYTES = Number.isFinite(MAX_MB) && MAX_MB > 0 ? MAX_MB * 1024 * 1024 : Number.POSITIVE_INFINITY
/** A `meta` field is a few hundred bytes of JSON; anything past this is not one. */
const MAX_META_BYTES = 256 * 1024
/** Half-received uploads older than this are leftovers of a crash. */
const STALE_PART_MS = 6 * 3_600_000

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '')
const numberOr = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

class TooLarge extends Error {}

/** What a multipart upload holds: the `meta` JSON, and the audio, already written to a temporary file. */
interface Parsed { meta: string | null; audio: { path: string; size: number; mime: string } | null }

/**
 * Reads the upload as a stream. The audio goes straight to a temporary file as it arrives, so a 3-hour recording costs
 * kilobytes of memory instead of several times its size (parsing the whole form in memory is what a 512 MB container
 * cannot afford). The caller removes `audio.path`; on failure this removes it itself.
 */
function parseUpload(request: Request, tmpDir: string): Promise<Parsed> {
  return new Promise<Parsed>((resolve, reject) => {
    const parsed: Parsed = { meta: null, audio: null }
    let parser: ReturnType<typeof busboy>
    try {
      parser = busboy({ headers: request.headers, limits: { files: 1, fileSize: Number.isFinite(MAX_BYTES) ? MAX_BYTES : undefined, fieldSize: MAX_META_BYTES, fields: 8 } })
    } catch (error) { reject(error); return }
    const writes: Array<Promise<void>> = []
    let failed = false
    const fail = (error: unknown) => {
      if (failed) return
      failed = true
      request.unpipe(parser)
      request.resume() // let the rest of the body drain so the response can be sent
      const path = parsed.audio?.path
      void Promise.allSettled(writes).then(() => (path ? rm(path, { force: true }) : undefined)).finally(() => reject(error))
    }

    parser.on('field', (name, value, info) => {
      if (name !== 'meta') return
      if (info.valueTruncated) fail(new TooLarge('meta is too large'))
      else parsed.meta = value
    })
    parser.on('file', (name, file, info) => {
      if (name !== 'audio' || parsed.audio) { file.resume(); return }
      const record = { path: join(tmpDir, `${randomUUID()}.part`), size: 0, mime: info.mimeType }
      parsed.audio = record
      file.on('data', (chunk: Buffer) => { record.size += chunk.length })
      file.on('limit', () => fail(new TooLarge('too large')))
      writes.push(pipeline(file, createWriteStream(record.path)).catch(fail))
    })
    parser.on('error', fail)
    request.on('error', fail)
    request.on('aborted', () => fail(new Error('upload aborted')))
    parser.on('close', () => { if (!failed) void Promise.all(writes).then(() => { if (!failed) resolve(parsed) }) })
    request.pipe(parser)
  })
}

/** Deletes half-received uploads a crash left behind. Called once at startup. */
export async function sweepUploads(dataDir: string): Promise<void> {
  const dir = join(dataDir, 'tmp', 'uploads')
  let names: string[]
  try { names = await readdir(dir) } catch { return }
  await Promise.all(names.map(async name => {
    const path = join(dir, name)
    try { if (Date.now() - (await stat(path)).mtimeMs > STALE_PART_MS) await rm(path, { force: true }) } catch { /* gone already */ }
  }))
}

/** `POST /v1/notes`: multipart `meta` (JSON) + `audio`. 201 stored, 409 already had it. */
export async function handleIngest(request: Request, response: Response, store: Store, config: Config): Promise<NoteMeta | null> {
  const declared = Number(request.headers['content-length'] ?? 0)
  if (declared > MAX_BYTES) { response.status(413).json({ error: 'too large' }); return null }

  const tmpDir = join(config.dataDir, 'tmp', 'uploads')
  await mkdir(tmpDir, { recursive: true })
  let parsed: Parsed
  try { parsed = await parseUpload(request, tmpDir) } catch (error) {
    if (error instanceof TooLarge) response.status(413).json({ error: 'too large' })
    else response.status(400).json({ error: 'unreadable upload' })
    return null
  }
  try { return await storeUpload(parsed, request, response, store) } finally { if (parsed.audio) await rm(parsed.audio.path, { force: true }) }
}

async function storeUpload(parsed: Parsed, request: Request, response: Response, store: Store): Promise<NoteMeta | null> {
  let raw: Record<string, unknown>
  try { raw = JSON.parse(parsed.meta ?? '') as Record<string, unknown> } catch { response.status(422).json({ error: 'meta is not JSON' }); return null }
  const audio = parsed.audio
  const id = raw && typeof raw.id === 'string' ? raw.id : ''
  if (!UUID.test(id) || !audio) { response.status(422).json({ error: 'meta.id and audio are required' }); return null }
  const key = request.headers['idempotency-key']
  if (key && key !== id) { response.status(422).json({ error: 'Idempotency-Key must equal meta.id' }); return null }

  const mime = text(raw.mime, 100) || audio.mime
  const created = new Date(text(raw.createdAt, 40))
  const meta: NoteMeta = {
    id,
    createdAt: Number.isNaN(created.getTime()) ? new Date().toISOString() : created.toISOString(),
    durationMs: numberOr(raw.durationMs, 0),
    mime,
    size: numberOr(raw.size, audio.size),
    title: text(raw.title, 140),
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 12).map(tag => tag.slice(0, 40)) : [],
    marks: Array.isArray(raw.marks) ? raw.marks.filter((mark): mark is number => typeof mark === 'number' && mark >= 0).slice(0, 500) : [],
    recovered: raw.recovered === true,
    source: raw.source === 'import' ? 'import' : 'record',
    device: text(raw.device, 60),
    timezone: text(raw.timezone, 60) || 'UTC',
    utcOffsetMinutes: numberOr(raw.utcOffsetMinutes, 0),
    app: text(raw.app, 60),
    receivedAt: new Date().toISOString(),
    audioFile: null,
    audioBytes: 0,
  }
  const extension = EXTENSIONS[mime.split(';')[0]?.trim().toLowerCase() ?? ''] ?? 'bin'
  const stored = await store.saveUpload(meta, Readable.toWeb(createReadStream(audio.path)) as unknown as ReadableStream<Uint8Array>, extension, audio.size) // streamed from the temporary file: the recording is never held in memory
  if (!stored) { response.status(409).json({ ok: true, id, duplicate: true }); return null }
  response.status(201).json({ ok: true, id })
  return meta
}
