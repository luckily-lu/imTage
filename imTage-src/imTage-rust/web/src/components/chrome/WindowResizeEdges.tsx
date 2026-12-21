import { desktopWindow } from '@/lib/ipc'
import { useWindowState } from '@/lib/hooks/useWindowState'

/**
 * Frameless Windows top-edge resize strips (4px tall, invisible).
 * Disabled automatically when maximized or in borderless fullscreen.
 */
export function WindowResizeEdges() {
  const { maximized, fullscreen } = useWindowState()
  if (maximized || fullscreen) return null

  return (
    <>
      <div
        aria-hidden="true"
        className="fixed top-0 left-0 z-[80] h-[5px] w-[10px] cursor-nwse-resize"
        onPointerDown={(e) => {
          if (e.button === 0) desktopWindow.resizeNW()
        }}
      />
      <div
        aria-hidden="true"
        className="fixed top-0 right-[10px] left-[10px] z-[80] h-[4px] cursor-ns-resize"
        onPointerDown={(e) => {
          if (e.button === 0) desktopWindow.resizeN()
        }}
      />
      <div
        aria-hidden="true"
        className="fixed top-0 right-0 z-[80] h-[5px] w-[10px] cursor-nesw-resize"
        onPointerDown={(e) => {
          if (e.button === 0) desktopWindow.resizeNE()
        }}
      />
    </>
  )
}
