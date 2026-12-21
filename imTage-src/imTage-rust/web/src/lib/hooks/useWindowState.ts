import { useEffect, useState } from 'react'

export function useWindowState() {
  const [maximized, setMaximized] = useState(
    () => document.documentElement.dataset.maximized === 'true'
  )
  const [fullscreen, setFullscreen] = useState(
    () => document.documentElement.dataset.fullscreen === 'true'
  )

  useEffect(() => {
    const sync = () => {
      setMaximized(document.documentElement.dataset.maximized === 'true')
      setFullscreen(
        Boolean(document.fullscreenElement) || document.documentElement.dataset.fullscreen === 'true'
      )
    }
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-maximized', 'data-fullscreen'],
    })
    document.addEventListener('fullscreenchange', sync)
    return () => {
      obs.disconnect()
      document.removeEventListener('fullscreenchange', sync)
    }
  }, [])

  return { maximized, fullscreen }
}
