import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { animate, m, useMotionValue } from 'motion/react'
import { ViewerFlipEase } from '@/lib/spring'
import type { ViewerFlipTransition } from './viewer-motion'

export interface SharedElementOverlayProps {
  transition: ViewerFlipTransition
  onPaintReady?: () => void
  onHandoffReady?: () => void
  onComplete: () => void
}

/**
 * Zero-blank-frame, crop-morphing GPU FLIP overlay:
 * - Synchronously blits the already-decoded source `HTMLImageElement` onto `<canvas>` in `useLayoutEffect`
 *   BEFORE Frame 0 paints — eliminating the 2~3 frame async `<img>` decode hole!
 * - Smoothly morphs both the outer clipping box (`borderRadius` 6px <-> 8px) and inner `object-cover <-> object-contain`
 *   crop geometry so panoramic/tall cards have 0px crop jump on entry & exit.
 */
export function SharedElementOverlay({
  transition,
  onPaintReady,
  onHandoffReady,
  onComplete,
}: SharedElementOverlayProps) {
  const x = useMotionValue(transition.from.left)
  const y = useMotionValue(transition.from.top)
  const width = useMotionValue(transition.from.width)
  const height = useMotionValue(transition.from.height)
  const borderRadius = useMotionValue(transition.from.borderRadius)
  const innerX = useMotionValue(transition.fromInner.x)
  const innerY = useMotionValue(transition.fromInner.y)
  const innerW = useMotionValue(transition.fromInner.width)
  const innerH = useMotionValue(transition.fromInner.height)
  const opacity = useMotionValue(1)

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [hasCanvasBitmap, setHasCanvasBitmap] = useState(false)

  const onPaintReadyRef = useRef(onPaintReady)
  const onHandoffRef = useRef(onHandoffReady)
  const onCompleteRef = useRef(onComplete)
  onPaintReadyRef.current = onPaintReady
  onHandoffRef.current = onHandoffReady
  onCompleteRef.current = onComplete

  // Synchronously blit already-decoded pixels BEFORE WebView2 composites Frame 0!
  useLayoutEffect(() => {
    x.set(transition.from.left)
    y.set(transition.from.top)
    width.set(transition.from.width)
    height.set(transition.from.height)
    borderRadius.set(transition.from.borderRadius)
    innerX.set(transition.fromInner.x)
    innerY.set(transition.fromInner.y)
    innerW.set(transition.fromInner.width)
    innerH.set(transition.fromInner.height)
    opacity.set(1)

    const srcDrawable = transition.sourceImage
    const canvas = canvasRef.current
    if (srcDrawable && canvas) {
      let srcW = 0
      let srcH = 0
      if (srcDrawable instanceof HTMLImageElement) {
        if (srcDrawable.complete && srcDrawable.naturalWidth > 0) {
          srcW = srcDrawable.naturalWidth
          srcH = srcDrawable.naturalHeight
        }
      } else if (srcDrawable instanceof HTMLVideoElement) {
        if (srcDrawable.readyState >= 2 && srcDrawable.videoWidth > 0) {
          srcW = srcDrawable.videoWidth
          srcH = srcDrawable.videoHeight
        }
      } else {
        srcW = srcDrawable.width
        srcH = srcDrawable.height
      }
      if (srcW > 0 && srcH > 0) {
        try {
          const dpr = Math.min(window.devicePixelRatio || 1, 2)
          const maxDispW = Math.max(transition.fromInner.width, transition.toInner.width, 64)
          const maxDispH = Math.max(transition.fromInner.height, transition.toInner.height, 64)
          const neededScale = Math.max(
            (maxDispW * dpr) / srcW,
            (maxDispH * dpr) / srcH
          )
          const scale = Math.min(
            1,
            neededScale,
            1920 / Math.max(srcW, srcH)
          )
          const cw = Math.max(1, Math.round(srcW * scale))
          const ch = Math.max(1, Math.round(srcH * scale))
          canvas.width = cw
          canvas.height = ch
          const ctx = canvas.getContext('2d')
          if (ctx) {
            ctx.clearRect(0, 0, cw, ch)
            ctx.drawImage(srcDrawable, 0, 0, cw, ch)
            setHasCanvasBitmap(true)
            onPaintReadyRef.current?.()
            return
          }
        } catch {
          // Fallback to <img> below
        }
      }
    }
    setHasCanvasBitmap(false)
  }, [
    transition,
    x,
    y,
    width,
    height,
    borderRadius,
    innerX,
    innerY,
    innerW,
    innerH,
    opacity,
  ])

  useEffect(() => {
    let handoffDone = false
    let finished = false

    const duration = transition.variant === 'exit' ? 0.25 : 0.28
    const base = { duration, ease: ViewerFlipEase }
    const anims: Array<{ stop: () => void }> = []

    const finish = () => {
      if (finished) return
      finished = true
      onCompleteRef.current()
    }

    const completeExitSafely = () => {
      const targetImg = transition.targetElement?.querySelector<HTMLImageElement>('img')
      if (targetImg && (!targetImg.complete || targetImg.naturalWidth === 0)) {
        // Wait briefly for newly virtual-mounted target tile thumbnail to finish decoding before revealing
        let done = false
        const settle = () => {
          if (done) return
          done = true
          finish()
        }
        const cap = window.setTimeout(settle, 90)
        if (typeof targetImg.decode === 'function') {
          targetImg
            .decode()
            .catch(() => {})
            .finally(() => {
              window.clearTimeout(cap)
              settle()
            })
        } else {
          targetImg.addEventListener('load', settle, { once: true })
          targetImg.addEventListener('error', settle, { once: true })
        }
        return
      }
      finish()
    }

    const handoff = () => {
      if (handoffDone) return
      handoffDone = true
      if (transition.variant === 'entry') {
        onHandoffRef.current?.()
        const fade = animate(opacity, 0, {
          duration: 0.075,
          ease: [0.32, 0.72, 0, 1],
          onComplete: finish,
        })
        anims.push(fade)
      } else {
        completeExitSafely()
      }
    }

    anims.push(
      animate(x, transition.to.left, base),
      animate(y, transition.to.top, base),
      animate(width, transition.to.width, { ...base, onComplete: handoff }),
      animate(height, transition.to.height, base),
      animate(borderRadius, transition.to.borderRadius, base),
      animate(innerX, transition.toInner.x, base),
      animate(innerY, transition.toInner.y, base),
      animate(innerW, transition.toInner.width, base),
      animate(innerH, transition.toInner.height, base)
    )

    let finishTimer = 0
    const safetyTimer = window.setTimeout(() => {
      if (!handoffDone) handoff()
      finishTimer = window.setTimeout(finish, 120)
    }, 430)

    return () => {
      window.clearTimeout(safetyTimer)
      window.clearTimeout(finishTimer)
      finished = true
      anims.forEach((a) => a.stop())
    }
  }, [
    transition,
    x,
    y,
    width,
    height,
    borderRadius,
    innerX,
    innerY,
    innerW,
    innerH,
    opacity,
  ])

  return (
    <m.div
      data-flip-overlay="true"
      aria-hidden="true"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        zIndex: 24,
        pointerEvents: 'none',
        overflow: 'hidden',
        x,
        y,
        width,
        height,
        borderRadius,
        opacity,
      }}
    >
      <m.canvas
        ref={canvasRef}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          x: innerX,
          y: innerY,
          width: innerW,
          height: innerH,
          display: hasCanvasBitmap ? 'block' : 'none',
        }}
      />
      {!hasCanvasBitmap && (
        <m.img
          src={transition.imageSrc}
          alt=""
          decoding="sync"
          draggable={false}
          onLoad={() => onPaintReadyRef.current?.()}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            x: innerX,
            y: innerY,
            width: innerW,
            height: innerH,
          }}
          className="object-fill"
        />
      )}
    </m.div>
  )
}
