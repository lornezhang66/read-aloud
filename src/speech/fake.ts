// Deterministic no-OS speaker used by plugin tests and check scenarios.
// Selected with engine setting "fake" (never offered in the Settings UI).

export class FakeSpeaker {
  private pending: ((o: 'done' | 'interrupted') => void) | null = null
  private stopped = false

  speak(text: string, _opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    this.stopped = false
    return new Promise((resolve) => {
      this.pending = resolve
      setTimeout(() => {
        if (this.pending === resolve) {
          this.pending = null
          resolve(this.stopped ? 'interrupted' : 'done')
        }
      }, 5)
    })
  }

  stop(): void {
    this.stopped = true
    const resolve = this.pending
    this.pending = null
    resolve?.('interrupted')
  }

  dispose(): void {
    this.stop()
  }
}
