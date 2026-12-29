// VirtualMasonry mounts several screens of cards. Keep the waiting list here,
// where we can drop unmounted cards and reprioritize after each scroll, before
// the native transport puts their requests into a per-host FIFO.
type Entry = {
  site: string
  distance: () => number
  start: () => void
}

export function createThumbnailQueue(schedule: (callback: () => void) => void, limit = 6) {
  const waiting = new Set<Entry>()
  const running = new Set<Entry>()
  let scheduled = false

  function pump() {
    scheduled = false
    const used = new Map<string, number>()
    for (const job of running) used.set(job.site, (used.get(job.site) || 0) + 1)
    const jobs = [...waiting]
      .filter((job) => (used.get(job.site) || 0) < limit)
      .map((job) => ({ job, distance: job.distance() }))
      .sort((a, b) => a.distance - b.distance)
    for (const { job } of jobs) {
      const n = used.get(job.site) || 0
      if (n >= limit || !waiting.delete(job)) continue
      used.set(job.site, n + 1)
      running.add(job)
      job.start()
    }
  }

  function wake() {
    if (!scheduled && waiting.size) {
      scheduled = true
      schedule(pump)
    }
  }

  return (job: Entry) => {
    waiting.add(job)
    wake()
    return () => {
      waiting.delete(job)
      if (running.delete(job)) wake()
    }
  }
}

export const queueThumbnail = createThumbnailQueue((run) => requestAnimationFrame(run))
