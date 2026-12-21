import { useEffect, useRef } from 'react'
import { animate, m, useMotionValue } from 'motion/react'
import { ViewerFlipEase } from '@/lib/spring'
import type { ViewerFlipTransition } from './viewer-motion'

export interface SharedElementOverlayProps {
  transition: ViewerFlipTransition
  onHandoffReady?: () => void
  onComplete: () => void
}

/**
 * GPU-driven shared-element FLIP overlay adapted from Afilmory's SharedElementTransitionPreview.
 * Callbacks are kept in refs so parent re-renders (palette / detail hydration) NEVER restart or stall the transition.
 */
export function SharedElementOverlay({
  transition,
  onHandoffReady,
  onComplete,
}: SharedElementOverlayProps) {
  const x = useMotionValue(transition.from.left)
  const y = useMotionValue(transition.from.top)
  const width = useMotionValue(transition.from.width)
  const height = useMotionValue(transition.from.height)
  const borderRadius = useMotionValue(transition.from.borderRadius)
  const opacity = useMotionValue(1)

  const onHandoffRef = useRef(onHandoffReady)
  const onCompleteRef = useRef(onComplete)
  onHandoffRef.current = onHandoffReady
  onCompleteRef.current = onComplete

  useEffect(() => {
    let handoffDone = false
    let finished = false

    // Snap motion values to exact start rect for this transition instance
    x.set(transition.from.left)
    y.set(transition.from.top)
    width.set(transition.from.width)
    height.set(transition.from.height)
    borderRadius.set(transition.from.borderRadius)
    opacity.set(1)

    const base = { duration: 0.30, ease: ViewerFlipEase }
    const anims: Array<{ stop: () => void }> = []

    const finish = () => {
      if (finished) return
      finished = true
      onCompleteRef.current()
    }

    const handoff = () => {
      if (handoffDone) return
      handoffDone = true
      if (transition.variant === 'entry') {
        onHandoffRef.current?.()
        // Brief overlap crossfade so stage image paints cleanly beneath before removing overlay
        const fade = animate(opacity, 0, {
          duration: 0.09,
          ease: [0.32, 0.72, 0, 1],
          onComplete: finish,
        })
        anims.push(fade)
      } else {
        finish()
      }
    }

    anims.push(
      animate(x, transition.to.left, base),
      animate(y, transition.to.top, base),
      animate(width, transition.to.width, { ...base, onComplete: handoff }),
      animate(height, transition.to.height, base),
      animate(borderRadius, transition.to.borderRadius, base)
    )

    // Safety fallback timer in case reduced-motion or tab background skips onComplete
    const safetyTimer = window.setTimeout(() => {
      if (!handoffDone) handoff()
      window.setTimeout(finish, 140)
    }, 460)

    return () => {
      window.clearTimeout(safetyTimer)
      anims.forEach((a) => a.stop())
    }
  }, [transition, x, y, width, height, borderRadius, opacity])

  return (
    <m.div
      data-flip-overlay="true"
      aria-hidden="true"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        zIndex: 62,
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
      <img
        src={transition.imageSrc}
        alt=""
        draggable={false}
        className="size-full object-contain"
      />
    </m.div>
  )
}
