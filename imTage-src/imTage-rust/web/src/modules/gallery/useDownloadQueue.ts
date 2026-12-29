import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isBusyDownloadState, onlineApi, type OnlineDownloadTask } from '@/lib/api/online'

// The settings dialog and gallery share the same queue snapshot. A successful
// submit only means queued. Re-read the archive when a page leaves the queue.
export function useDownloadQueue(started: boolean, onSettled: (keys: Set<string>) => void) {
  const [tasks, setTasks] = useState<OnlineDownloadTask[]>([])
  const pending = useRef(new Set<string>())
  const previous = useRef(new Map<string, OnlineDownloadTask>())
  const generation = useRef(0)
  const timer = useRef(0)

  const reload = useCallback(async function refresh(submitted?: string) {
    if (!started) return
    if (submitted) pending.current.add(submitted)
    const request = ++generation.current
    window.clearTimeout(timer.current)
    try {
      const { tasks: next } = await onlineApi.listDownloads()
      if (request !== generation.current) return
      const active = new Set<string>()
      const settled = new Set(pending.current)
      for (const task of next) {
        const key = `${task.site}-${task.remote}`
        const old = previous.current.get(task.id)
        if (isBusyDownloadState(task.state)) active.add(key)
        else if (old && old.state !== task.state) settled.add(key)
      }
      for (const key of active) settled.delete(key)
      previous.current = new Map(next.map((task) => [task.id, task]))
      pending.current = active
      setTasks(next)
      if (settled.size) onSettled(settled)
    } catch {
      // A transient failure reading the queue must not look like completion.
    }
    if (request === generation.current && pending.current.size) {
      timer.current = window.setTimeout(() => void refresh(), 900)
    }
  }, [started, onSettled])

  useEffect(() => {
    void reload()
    return () => {
      generation.current++
      window.clearTimeout(timer.current)
    }
  }, [reload])

  const busyKeys = useMemo(() => new Set(tasks
    .filter((task) => isBusyDownloadState(task.state))
    .map((task) => `${task.site}-${task.remote}`)), [tasks])
  return { tasks, reload, busyKeys }
}
