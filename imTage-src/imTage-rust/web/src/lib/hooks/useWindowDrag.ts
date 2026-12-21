import { useCallback, useRef } from 'react'
import { desktopWindow } from '@/lib/ipc'

const NON_DRAG_SELECTOR =
  'button, input, textarea, select, a, summary, label, [role="button"], [role="menuitem"], [data-no-drag="true"]'

/**
 * Standard frameless drag area: dragging empty space moves window,
 * double-click toggles maximize, right-click opens native Windows system menu.
 */
export function useWindowDragHandlers() {
  const onPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    const target = e.target instanceof Element ? e.target : null
    if (target?.closest(NON_DRAG_SELECTOR)) return
    e.preventDefault()
    const sx = e.clientX
    const sy = e.clientY
    const ac = new AbortController()
    const { signal } = ac
    window.addEventListener(
      'pointermove',
      (mv) => {
        if ((mv.buttons & 1) === 0) {
          ac.abort()
          return
        }
        if (Math.hypot(mv.clientX - sx, mv.clientY - sy) >= 2) {
          ac.abort()
          desktopWindow.drag()
        }
      },
      { signal, passive: true }
    )
    window.addEventListener('pointerup', () => ac.abort(), { once: true, signal })
    window.addEventListener('pointercancel', () => ac.abort(), { once: true, signal })
  }, [])

  const onDoubleClick = useCallback((e: React.MouseEvent<HTMLElement>) => {
    const target = e.target instanceof Element ? e.target : null
    if (target?.closest(NON_DRAG_SELECTOR)) return
    desktopWindow.toggleMaximize()
  }, [])

  const onContextMenu = useCallback((e: React.MouseEvent<HTMLElement>) => {
    const target = e.target instanceof Element ? e.target : null
    if (target?.closest(NON_DRAG_SELECTOR)) return
    e.preventDefault()
    desktopWindow.sysMenu()
  }, [])

  return { onPointerDown, onDoubleClick, onContextMenu }
}

/**
 * Special capsule drag behavior for the top-right Window Controls glass block
 * (Minimize / Maximize / Close):
 * - Crisp click triggers the button normally.
 * - Holding & moving >= 3px (or holding down for >= 240ms) initiates native
 *   window drag and suppresses the subsequent button click cleanly.
 */
export function useWindowControlsCapsuleDrag() {
  const draggedRef = useRef(false)

  const onPointerDownCapture = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    draggedRef.current = false
    const sx = e.clientX
    const sy = e.clientY
    const ac = new AbortController()
    const { signal } = ac

    const triggerDrag = () => {
      if (draggedRef.current) return
      draggedRef.current = true
      ac.abort()
      desktopWindow.drag()
    }

    const holdTimer = window.setTimeout(() => {
      triggerDrag()
    }, 240)

    const cleanup = () => {
      window.clearTimeout(holdTimer)
      ac.abort()
    }

    window.addEventListener(
      'pointermove',
      (mv) => {
        if ((mv.buttons & 1) === 0) {
          cleanup()
          return
        }
        if (Math.hypot(mv.clientX - sx, mv.clientY - sy) >= 3) {
          window.clearTimeout(holdTimer)
          triggerDrag()
        }
      },
      { signal, passive: true }
    )
    window.addEventListener('pointerup', cleanup, { once: true, signal })
    window.addEventListener('pointercancel', cleanup, { once: true, signal })
  }, [])

  const onClickCapture = useCallback((e: React.MouseEvent<HTMLElement>) => {
    if (draggedRef.current) {
      draggedRef.current = false
      e.preventDefault()
      e.stopPropagation()
    }
  }, [])

  const onContextMenu = useCallback((e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault()
    desktopWindow.sysMenu()
  }, [])

  return { onPointerDownCapture, onClickCapture, onContextMenu }
}
