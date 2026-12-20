import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NOTE_ID, run, tempDir, testConfig, upload, type Running } from './helpers.ts'

let dir: Awaited<ReturnType<typeof tempDir>>
let server: Running

beforeAll(async () => { dir = await tempDir(); server = await run(testConfig(dir.dir, { workerEnabled: false })) })
afterAll(async () => { await server.stop(); await dir.clean() })

describe('the upload contract the recorder app relies on', () => {
  it('answers health without a token, and ping only with the right one', async () => {
    expect((await fetch(`${server.base}/health`)).status).toBe(200)
    expect((await fetch(`${server.base}/v1/ping`)).status).toBe(401)
    expect((await fetch(`${server.base}/v1/ping`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401)
    expect((await fetch(`${server.base}/v1/ping`, { headers: { Authorization: 'Bearer test-ingest-token-123' } })).status).toBe(200)
  })

  it('allows the browser preflight from the app origin', async () => {
    const response = await fetch(`${server.base}/v1/notes`, { method: 'OPTIONS', headers: { Origin: 'https://voice.test', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,idempotency-key' } })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-headers')).toMatch(/Idempotency-Key/)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('stores the audio and what the app said about it', async () => {
    const response = await upload(server.base, { extra: { tags: ['a', 3, 'b'], title: 'Hello' } })
    expect(response.status).toBe(201)
    const meta = JSON.parse(await readFile(join(dir.dir, 'inbox', NOTE_ID, 'meta.json'), 'utf8'))
    expect(meta).toMatchObject({ id: NOTE_ID, title: 'Hello', tags: ['a', 'b'], marks: [8000], device: 'Pixel', utcOffsetMinutes: 330, audioFile: 'audio.webm', audioBytes: 8, source: 'record' })
    expect([...(await readFile(join(dir.dir, 'inbox', NOTE_ID, 'audio.webm')))].slice(0, 4)).toEqual([0x1a, 0x45, 0xdf, 0xa3])
  })

  it('rejects uploads without a token, with bad ids, or a mismatched key', async () => {
    expect((await fetch(`${server.base}/v1/notes`, { method: 'POST', body: new FormData() })).status).toBe(401)
    expect((await upload(server.base, { id: '../../etc/passwd', key: null })).status).toBe(422)
    expect((await upload(server.base, { id: '11111111-2222-4333-8444-555555555555', key: NOTE_ID })).status).toBe(422)
    expect((await fetch(`${server.base}/v1/notes`, { method: 'POST', headers: { Authorization: 'Bearer test-ingest-token-123' }, body: 'plain text' })).status).toBe(400)
    expect((await fetch(`${server.base}/nope`)).status).toBe(404)
  })

  it('ignores a hostile meta field instead of trusting it', async () => {
    const id = '55555555-5555-4555-8555-555555555555'
    expect((await upload(server.base, { id, extra: { createdAt: 'not a date', durationMs: 'x', marks: [-5, 'a', 12], timezone: 5, source: '../../x' } })).status).toBe(201)
    const meta = JSON.parse(await readFile(join(dir.dir, 'inbox', id, 'meta.json'), 'utf8'))
    expect(meta).toMatchObject({ durationMs: 0, marks: [12], timezone: 'UTC', source: 'record' })
    expect(Number.isNaN(new Date(meta.createdAt).getTime())).toBe(false)
  })
})

describe('streamed uploads', () => {
  const auth = { Authorization: 'Bearer test-ingest-token-123' }
  const parts = async () => readdir(join(dir.dir, 'tmp', 'uploads')).catch(() => [] as string[])

  it('accepts the audio before the meta and leaves no temporary file behind', async () => {
    const id = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
    const form = new FormData()
    form.append('audio', new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6])], { type: 'audio/webm' }), 'a.webm')
    form.append('meta', JSON.stringify({ id, mime: 'audio/webm', createdAt: '2026-10-30T03:42:00.000Z' }))
    expect((await fetch(`${server.base}/v1/notes`, { method: 'POST', headers: auth, body: form })).status).toBe(201)
    expect((await readFile(join(dir.dir, 'inbox', id, 'audio.webm'))).length).toBe(10)
    expect(await parts()).toEqual([])
  })

  it('refuses a body that stops half way, and keeps nothing of it', async () => {
    const id = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
    const boundary = 'xBOUNDARYx'
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n{"id":"${id}"}\r\n--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="a.webm"\r\nContent-Type: audio/webm\r\n\r\nPARTIAL-AUDIO` // no closing boundary
    const response = await fetch(`${server.base}/v1/notes`, { method: 'POST', headers: { ...auth, 'content-type': `multipart/form-data; boundary=${boundary}` }, body })
    expect(response.status).toBe(400)
    expect(await readdir(join(dir.dir, 'inbox')).then(names => names.includes(id))).toBe(false)
    expect(await parts()).toEqual([])
  })

  it('tells a missing audio part from a missing meta', async () => {
    const form = new FormData()
    form.append('meta', JSON.stringify({ id: '99999999-9999-4999-8999-999999999999' }))
    expect((await fetch(`${server.base}/v1/notes`, { method: 'POST', headers: auth, body: form })).status).toBe(422)
  })
})

describe('long recordings', () => {
  it('says whether a note is stored, so the app can skip re-sending one whose answer was lost', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    const auth = { Authorization: 'Bearer test-ingest-token-123' }
    expect((await fetch(`${server.base}/v1/notes/${id}`, { headers: auth })).status).toBe(404)
    expect((await upload(server.base, { id })).status).toBe(201)
    const found = await fetch(`${server.base}/v1/notes/${id}`, { headers: auth })
    expect(found.status).toBe(200)
    expect(await found.json()).toMatchObject({ id, stored: true })
    expect((await fetch(`${server.base}/v1/notes/${id}`)).status).toBe(401)
    expect((await fetch(`${server.base}/v1/notes/not-a-note`, { headers: auth })).status).toBe(404)
  })

  it('takes a recording far over the old limits (24 MB transcription, used to be refused at the door too)', async () => {
    const big = '77777777-7777-4777-8777-777777777777'
    expect((await upload(server.base, { id: big, audio: new Uint8Array(40 * 1024 * 1024) })).status).toBe(201)
  })
})

describe('the transcript screen in the app', () => {
  it('answers 202 while there is no transcript yet, 404 for a note it does not have, and needs the token', async () => {
    const id = '88888888-8888-4888-8888-888888888888'
    const auth = { Authorization: 'Bearer test-ingest-token-123' }
    expect((await fetch(`${server.base}/v1/notes/${id}/transcript`, { headers: auth })).status).toBe(404)
    expect((await upload(server.base, { id })).status).toBe(201)
    const pending = await fetch(`${server.base}/v1/notes/${id}/transcript`, { headers: auth })
    expect(pending.status).toBe(202) // this test server transcribes nothing (no worker)
    expect(await pending.json()).toMatchObject({ status: 'pending' })
    expect((await fetch(`${server.base}/v1/notes/${id}/transcript`)).status).toBe(401)
  })
})
