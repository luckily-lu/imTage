import * as React from 'react'

/**
 * Pure-vector iT brand silhouette faithfully traced from imTage-icon-master.png
 * (IoU 99.0%) for crisp subpixel rendering on optical frosted glass surfaces.
 */
export function ImtageMark({ className, ...props }: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="184 256 948 762"
      fill="currentColor"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <circle cx="320" cy="392" r="131" />
      <path d="M 228 532 C 264 560, 304 573, 354 573 L 448 573 A 52 52 0 0 1 500 625 L 500 984 A 28 28 0 0 1 472 1012 L 388 1012 A 160 160 0 0 1 228 852 Z" />
      <path d="M 506 351 L 1022 351 Q 1039 351 1051 363 L 1117 429 Q 1131 444 1117 459 L 1051 526 Q 1039 538 1022 538 L 840 538 A 29 29 0 0 0 811 567 L 811 984 A 28 28 0 0 1 783 1012 L 631 1012 A 28 28 0 0 1 603 984 L 603 567 A 29 29 0 0 0 574 538 L 402 538 Q 395 538 399 532 A 163 163 0 0 0 480 404 L 480 377 A 26 26 0 0 1 506 351 Z" />
    </svg>
  )
}
