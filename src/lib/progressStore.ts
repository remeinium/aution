/**
 * One shared poller for "what is being written down right now", however many rows on screen want to know. It runs only
 * while something is listening and the page is visible, quickly while there is something in progress, slowly otherwise.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { isSignedIn } from './endpoint'
import { useSettings } from './hooks'
import { fetchProgress, type TranscribeProgress } from './server'
import type { Settings } from './types'

const FAST_MS = 3000
const SLOW_MS = 20_000
const NONE: Record<string, TranscribeProgress> = {}

let current: Record<string, TranscribeProgress> = NONE
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
let running = false
let credentials: Pick<Settings, 'endpoint' | 'token'> | null = null

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function publish(next: Record<string, TranscribeProgress>) {
  const same = Object.keys(next).length === Object.keys(current).length && Object.entries(next).every(([id, value]) => JSON.stringify(current[id]) === JSON.stringify(value))
  if (same) return
  current = Object.keys(next).length ? next : NONE
  listeners.forEach(listener => listener())
}

async function tick(): Promise<void> {
  clearTimeout(timer)
  if (!running || !credentials) return
  let delay = SLOW_MS
  if (document.visibilityState === 'visible') {
    const found = await fetchProgress(credentials)
    if (found) { publish(found); if (Object.keys(found).length) delay = FAST_MS } else publish(NONE)
  }
  if (running && listeners.size === 0) { stop(); return } // the last screen that cared has gone
  if (running) timer = setTimeout(() => void tick(), delay)
}

function start(settings: Pick<Settings, 'endpoint' | 'token'>) {
  credentials = settings
  if (running) return
  running = true
  document.addEventListener('visibilitychange', onVisible)
  void tick()
}

function stop() {
  running = false
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', onVisible)
  publish(NONE)
}

function onVisible() { if (document.visibilityState === 'visible') void tick() }

/** Progress of the signed-in person's recordings being written down, by note id. Empty when nothing is, or when signed out. */
export function useTranscribing(): Record<string, TranscribeProgress> {
  const { settings } = useSettings()
  const signedIn = isSignedIn(settings)
  const { endpoint, token } = settings
  useEffect(() => {
    if (!signedIn) return
    start({ endpoint, token })
    return () => { if (listeners.size === 0) stop() }
  }, [signedIn, endpoint, token])
  return useSyncExternalStore(subscribe, () => current)
}
