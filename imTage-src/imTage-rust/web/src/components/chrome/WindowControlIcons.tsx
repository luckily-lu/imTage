import type { SVGProps } from 'react'

/** Pixel-snapped 12×12 window control icons for razor-sharp rendering at 1x and HiDPI. */
export function WinMinIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 12 12" width={12} height={12} fill="none" aria-hidden="true" {...props}>
      <path d="M2.5 6h7" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" />
    </svg>
  )
}

export function WinMaxIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 12 12" width={12} height={12} fill="none" aria-hidden="true" {...props}>
      <rect
        x={2.25}
        y={2.25}
        width={7.5}
        height={7.5}
        rx={1.6}
        stroke="currentColor"
        strokeWidth={1.25}
      />
    </svg>
  )
}

export function WinRestoreIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 12 12" width={12} height={12} fill="none" aria-hidden="true" {...props}>
      <rect
        x={2}
        y={3.75}
        width={6.25}
        height={6.25}
        rx={1.35}
        stroke="currentColor"
        strokeWidth={1.25}
      />
      <path
        d="M4.1 3.75V3.1A1.1 1.1 0 0 1 5.2 2h3.7A1.1 1.1 0 0 1 10 3.1v3.7a1.1 1.1 0 0 1-1.1 1.1h-.65"
        stroke="currentColor"
        strokeWidth={1.25}
        strokeLinecap="round"
      />
    </svg>
  )
}

export function WinCloseIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 12 12" width={12} height={12} fill="none" aria-hidden="true" {...props}>
      <path
        d="M3 3l6 6M9 3L3 9"
        stroke="currentColor"
        strokeWidth={1.35}
        strokeLinecap="round"
      />
    </svg>
  )
}
