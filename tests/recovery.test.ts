import { beforeEach, describe, expect, it, vi } from 'vitest'

// An in-memory stand-in for IndexedDB, with a note whose recording was cut off.
const db = vi.hoisted(() => ({
  notes: new Map<string, { id: string; status: string; mime: string; durationMs: number; size?: number; recovered?: boolean }>(),
  chunks: new Map<string, Blob[]>(),
  audio: new Map<string, Blob>(),
  deleted: [] as string[],
}))
vi.mock('../src/lib/db', () => ({
  listNotes: async () => [...db.notes.values()],
  getNote: async (id: string) => db.notes.get(id),
  readChunks: async (id: string) => { await Promise.resolve(); return db.chunks.get(id) ?? [] },
  saveAudio: async (id: string, blob: Blob) => { db.audio.set(id, blob) },
  updateNote: async (id: string, patch: object) => { db.notes.set(id, { ...db.notes.get(id)!, ...patch }) },
  clearChunks: async (id: string) => { db.chunks.delete(id) },
  deleteNoteCompletely: async (id: string) => { db.deleted.push(id); db.notes.delete(id); db.audio.delete(id); db.chunks.delete(id) },
}))
vi.mock('../src/lib/changes', () => ({ notifyChanged: () => undefined }))

import { recoverInterrupted } from '../src/lib/recovery'

/** The Web Locks API in miniature: requests for one name run one after another. */
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>()
  return {
    query: async () => ({ held: [] as Array<{ name?: string }> }),
    request: (name: string, callback: () => Promise<unknown>) => {
      const run = (tails.get(name) ?? Promise.resolve()).then(callback)
      tails.set(name, run.catch(() => undefined))
      return run
    },
  }
}

beforeEach(() => {
  db.notes.clear(); db.chunks.clear(); db.audio.clear(); db.deleted.length = 0
  db.notes.set('a', { id: 'a', status: 'recording', mime: 'audio/webm;codecs=opus', durationMs: 0 })
  db.chunks.set('a', [new Blob(['one']), new Blob(['two'])])
  vi.stubGlobal('navigator', { locks: fakeLocks() })
})

describe('recovering a recording that was cut off', () => {
  it('rebuilds it from its chunks', async () => {
    expect(await recoverInterrupted()).toBe(1)
    expect(db.notes.get('a')).toMatchObject({ status: 'local', recovered: true, size: 6 })
    expect(db.audio.get('a')?.size).toBe(6)
  })

  it('does not delete the recovered note when two tabs recover at once', async () => {
    const results = await Promise.all([recoverInterrupted(), recoverInterrupted()])
    expect(results.reduce((a, b) => a + b, 0)).toBe(1) // recovered once, not twice
    expect(db.deleted).toEqual([])
    expect(db.audio.get('a')?.size).toBe(6)
    expect(db.notes.get('a')?.status).toBe('local')
  })

  it('still removes a note that has no audio at all', async () => {
    db.chunks.set('a', [])
    await recoverInterrupted()
    expect(db.deleted).toEqual(['a'])
  })
})
