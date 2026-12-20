import { describeProgress } from '../lib/progress'
import type { TranscribeProgress } from '../lib/server'

/** A progress bar with the time left, for a recording being written down on the server. */
export function TranscribeBar({ progress }: { progress: TranscribeProgress }) {
  const view = describeProgress(progress)
  return <div className="transcribe-progress">
    <div className="transcribe-track" role="progressbar" aria-label="Transcribing" aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.percent ?? undefined} aria-valuetext={view.label}>
      <div className={`transcribe-fill${view.percent === null ? ' indeterminate' : ''}`} style={view.percent === null ? undefined : { width: `${view.percent}%` }} />
    </div>
    <span className="transcribe-label" aria-live="off">{view.label}</span>
  </div>
}
