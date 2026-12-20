/** Keeps the screen on while recording, because most phones stop the microphone once the page is hidden. */
export class ScreenLock {
  private sentinel: WakeLockSentinel | null = null
  private wanted = false

  private readonly onVisible = () => {
    if (this.wanted && document.visibilityState === 'visible') void this.acquire()
  }

  async hold(): Promise<void> {
    this.wanted = true
    document.addEventListener('visibilitychange', this.onVisible)
    await this.acquire()
  }

  async release(): Promise<void> {
    this.wanted = false
    document.removeEventListener('visibilitychange', this.onVisible)
    const sentinel = this.sentinel
    this.sentinel = null
    try { await sentinel?.release() } catch { /* already released */ }
  }

  private acquiring: Promise<void> | null = null

  /** One request at a time: two overlapping ones (hold() and a visibility change) would each get a sentinel and orphan one. */
  private acquire(): Promise<void> {
    this.acquiring ??= this.request().finally(() => { this.acquiring = null })
    return this.acquiring
  }

  private async request(): Promise<void> {
    try {
      if (!('wakeLock' in navigator) || this.sentinel) return
      const sentinel = await navigator.wakeLock.request('screen')
      if (!this.wanted) { await sentinel.release().catch(() => undefined); return } // recording ended while the request was pending
      this.sentinel = sentinel
      sentinel.addEventListener('release', () => { if (this.sentinel === sentinel) this.sentinel = null })
    } catch {
      // Denied (low battery, unsupported). Recording still works.
    }
  }
}
