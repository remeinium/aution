/** Wording for how far a recording has got in being written down. Pure, so it can be tested without a screen. */
import type { TranscribeProgress } from './server'

/** `about 12 min left`, `about 1 h 5 min left`, `less than a minute left`. Rounded up, so it errs on the side of finishing early. */
export function formatEta(seconds: number): string {
  if (seconds < 60) return 'less than a minute left'
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `about ${minutes} min left`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return `about ${hours} h${rest ? ` ${rest} min` : ''} left`
}

/** Whole percent, never 100 until it is really done (a bar that sits at 100% while still working looks broken). */
export const percentOf = (fraction: number): number => Math.min(99, Math.max(0, Math.floor(fraction * 100)))

export interface ProgressView {
  /** Null: show a moving bar with no number (the length is not known yet). */
  percent: number | null
  label: string
}

export function describeProgress(progress: TranscribeProgress): ProgressView {
  if (progress.phase === 'preparing') return { percent: null, label: 'Getting the recording ready…' }
  if (progress.fraction === null) return { percent: null, label: 'Transcribing…' }
  const percent = percentOf(progress.fraction)
  return { percent, label: `Transcribing · ${percent}%${progress.etaSec !== null ? ` · ${formatEta(progress.etaSec)}` : ' · working out the time left…'}` }
}
