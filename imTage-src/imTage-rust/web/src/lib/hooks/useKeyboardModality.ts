import { useEffect } from 'react'

const editableTarget = (node: EventTarget | null): boolean => {
  if (!(node instanceof Element)) return false
  return Boolean(node.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
}

/**
 * Only show keyboard focus rings during active keyboard navigation,
 * and block accidental desktop UI text selection outside editable inputs.
 */
export function useKeyboardModality() {
  useEffect(() => {
    let lastKeyboard = false
    let origin: { x: number; y: number } | null = null

    const setModality = (isKbd: boolean) => {
      lastKeyboard = isKbd
      document.documentElement.dataset.focusModality = isKbd ? 'keyboard' : 'pointer'
      if (!isKbd) origin = null
    }
    setModality(false)

    const onPointerDown = () => setModality(false)
    const onPointerMove = (e: PointerEvent) => {
      if (!lastKeyboard || e.pointerType !== 'mouse') return
      if (!origin) {
        origin = { x: e.clientX, y: e.clientY }
        return
      }
      if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 6) {
        setModality(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Tab') {
        setModality(true)
        return
      }
      if (
        ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(
          e.key
        ) &&
        !editableTarget(e.target)
      ) {
        setModality(true)
      }
    }
    const onSelectStart = (e: Event) => {
      if (!editableTarget(e.target)) {
        e.preventDefault()
      }
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('selectstart', onSelectStart, true)

    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointermove', onPointerMove, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('selectstart', onSelectStart, true)
    }
  }, [])
}
