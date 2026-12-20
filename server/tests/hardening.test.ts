import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { anchorQuote, chunkText, prepareTranscript } from '../src/digest.ts'
import { runCli } from '../src/llm-cli.ts'
import { Throttle } from '../src/oauth.ts'

const base = { INGEST_TOKEN: 'x'.repeat(20), STT_BASE_URL: 'http://stt:8000/v1' }

describe('numbers from the environment', () => {
  it.each([
    ['WORKER_INTERVAL_MS', 'soon'], ['WORKER_INTERVAL_MS', '0'], ['MAX_ATTEMPTS', '0'], ['MAX_ATTEMPTS', 'many'],
    ['LLM_MAX_INPUT_CHARS', '0'], ['LLM_MAX_INPUT_CHARS', 'lots'], ['PORT', '99999'], ['STT_MAX_MB', '-1'],
  ])('refuses %s=%s with a message that names it, instead of running with NaN', (name, value) => {
    expect(() => loadConfig({ ...base, [name]: value })).toThrow(new RegExp(name))
  })

  it('keeps the defaults when they are unset or blank', () => {
    const config = loadConfig({ ...base, WORKER_INTERVAL_MS: ' ' })
    expect(config).toMatchObject({ workerIntervalMs: 5000, maxAttempts: 8, port: 8787 })
  })
})

describe('splitting a transcript', () => {
  it('refuses a piece size that could never advance', () => {
    for (const size of [0, -5, Number.NaN]) expect(() => chunkText('a'.repeat(50) + '. ' + 'b'.repeat(50), size)).toThrow(RangeError)
    expect(chunkText('short', 1000)).toEqual(['short'])
  })
})

describe('anchoring quotes to a transcript', () => {
  const transcript = 'I need to call the bank tomorrow morning. Then we talk about Trapper and the weekly review. Nimal will send the invoice on Friday.'
  it('gives the same answer whether the transcript is prepared once or for every quote', () => {
    const prepared = prepareTranscript(transcript)
    for (const quote of ['call the bank tomorrow', 'nimal will send the invoice', 'send invoice friday nimal will', 'something never said at all']) {
      expect(anchorQuote(transcript, quote, prepared)).toBe(anchorQuote(transcript, quote))
    }
    expect(anchorQuote(transcript, 'nimal will send the invoice', prepared)).toBe('nimal will send the invoice')
    expect(anchorQuote(transcript, 'something never said at all', prepared)).toBeNull()
  })

  it('stays fast with many quotes on a long transcript', () => {
    const long = Array.from({ length: 20_000 }, (_, i) => `Sentence number ${i} about topic${i % 50}.`).join(' ')
    const prepared = prepareTranscript(long)
    const started = performance.now()
    for (let i = 0; i < 200; i += 1) anchorQuote(long, `sentence number ${i * 90} about topic${(i * 90) % 50} and more words`, prepared)
    expect(performance.now() - started).toBeLessThan(5000)
  })
})

describe('the command that sorts notes', () => {
  it('keeps multi-byte characters whole when they are split across output chunks', async () => {
    const script = "const e = Buffer.from('“café – 日本語”'); process.stdout.write(e.subarray(0, 2)); setTimeout(() => process.stdout.write(e.subarray(2, 9)), 30); setTimeout(() => process.stdout.write(e.subarray(9)), 60)"
    expect(await runCli([process.execPath, '-e', script], '')).toBe('“café – 日本語”')
  })
})

describe('the sign-in throttle', () => {
  it('forgets an address once its failures have aged out', () => {
    let now = 0
    const throttle = new Throttle(() => now)
    throttle.failed('1.2.3.4')
    expect(throttle.blocked('1.2.3.4')).toBe(false)
    now += 11 * 60_000
    expect(throttle.blocked('1.2.3.4')).toBe(false)
    expect((throttle as unknown as { perKey: Map<string, number[]> }).perKey.size).toBe(0)
    for (let i = 0; i < 1000; i += 1) throttle.blocked(`probe-${i}`) // asking about an address must not remember it
    expect((throttle as unknown as { perKey: Map<string, number[]> }).perKey.size).toBe(0)
  })
})
