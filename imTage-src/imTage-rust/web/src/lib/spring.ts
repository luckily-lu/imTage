import type { Transition } from 'motion/react'

export const Spring = {
  presets: {
    smooth: {
      type: 'spring' as const,
      visualDuration: 0.36,
      bounce: 0,
    },
    snappy: {
      type: 'spring' as const,
      visualDuration: 0.28,
      bounce: 0.12,
    },
    gentle: {
      type: 'spring' as const,
      visualDuration: 0.44,
      bounce: 0.04,
    },
    panel: {
      type: 'spring' as const,
      stiffness: 380,
      damping: 34,
      mass: 0.9,
    },
  },
  smooth(duration = 0.36): Transition {
    return {
      type: 'spring',
      visualDuration: duration,
      bounce: 0,
    }
  },
} as const

export const ViewerFlipEase = [0.22, 1, 0.36, 1] as const
