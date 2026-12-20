import { describe, expect, it } from 'vitest'
import { describeProgress, formatEta, percentOf } from '../src/lib/progress'
import { fetchProgress, fetchTranscript, parseProgress } from '../src/lib/server'

const creds = { endpoint: 'https://aution.example', token: 't' }
const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

describe('wording the time left', () => {
  it.each([
    [0, 'less than a minute left'], [59, 'less than a minute left'], [60, 'about 1 min left'], [61, 'about 2 min left'],
    [12 * 60, 'about 12 min left'], [59 * 60 + 1, 'about 1 h left'], [3900, 'about 1 h 5 min left'], [2 * 3600, 'about 2 h left'],
  ])('%i s -> %s', (seconds, text) => { expect(formatEta(seconds)).toBe(text) })

  it('never shows 100% while the work is still going', () => {
    expect(percentOf(1)).toBe(99)
    expect(percentOf(0.404)).toBe(40)
    expect(percentOf(-1)).toBe(0)
  })

  it('says what is happening in each phase', () => {
    expect(describeProgress({ phase: 'preparing', fraction: null, etaSec: null, elapsedSec: 1 })).toEqual({ percent: null, label: 'Getting the recording ready…' })
    expect(describeProgress({ phase: 'transcribing', fraction: null, etaSec: null, elapsedSec: 1 }).percent).toBeNull()
    expect(describeProgress({ phase: 'transcribing', fraction: 0.4, etaSec: null, elapsedSec: 5 }).label).toBe('Transcribing · 40% · working out the time left…')
    expect(describeProgress({ phase: 'transcribing', fraction: 0.4, etaSec: 600, elapsedSec: 400 })).toEqual({ percent: 40, label: 'Transcribing · 40% · about 10 min left' })
  })
})

describe('reading what the server sends', () => {
  it('keeps good reports and clamps odd numbers', () => {
    expect(parseProgress({ phase: 'transcribing', fraction: 7, etaSec: -3, elapsedSec: 'x' })).toEqual({ phase: 'transcribing', fraction: 1, etaSec: 0, elapsedSec: 0 })
    expect(parseProgress({ phase: 'unknown' })).toBeNull()
    expect(parseProgress(null)).toBeNull()
    expect(parseProgress('text')).toBeNull()
  })

  it('lists what is in progress by note id and ignores entries it cannot read', async () => {
    const found = await fetchProgress(creds, reply(200, { notes: { a: { phase: 'transcribing', fraction: 0.5, etaSec: 30, elapsedSec: 30 }, b: { nonsense: true } } }))
    expect(found).toEqual({ a: { phase: 'transcribing', fraction: 0.5, etaSec: 30, elapsedSec: 30 } })
  })

  it('is null, not an error, for a server without the feature or one that is unreachable', async () => {
    expect(await fetchProgress(creds, reply(404, {}))).toBeNull()
    expect(await fetchProgress(creds, (async () => { throw new Error('offline') }) as unknown as typeof fetch)).toBeNull()
  })

  it('carries progress on a transcript that is still being written, and tolerates an older server that sends none', async () => {
    const withProgress = await fetchTranscript(creds, 'id', reply(202, { status: 'pending', error: null, progress: { phase: 'transcribing', fraction: 0.2, etaSec: 90, elapsedSec: 20 } }))
    expect(withProgress).toMatchObject({ status: 'pending', progress: { fraction: 0.2, etaSec: 90 } })
    expect(await fetchTranscript(creds, 'id', reply(202, { status: 'pending', error: null }))).toMatchObject({ status: 'pending', progress: null })
  })
})
