import * as React from 'react'

export interface LinearBlurProps extends React.HTMLAttributes<HTMLDivElement> {
  strength?: number
  steps?: number
  falloffPercentage?: number
  tint?: string
  side?: 'left' | 'right' | 'top' | 'bottom'
}

const oppositeSide = {
  left: 'right',
  right: 'left',
  top: 'bottom',
  bottom: 'top',
} as const

/**
 * 8-step exponential progressive backdrop blur faithfully adapted from Afilmory's LinearBlur.
 * Fades scrolling photos smoothly beneath the compact 48px floating header without a hard seam.
 */
export function LinearBlur({
  strength = 96,
  steps = 8,
  falloffPercentage = 100,
  tint = 'var(--im-bg)',
  side = 'top',
  style,
  ...props
}: LinearBlurProps) {
  const actualSteps = Math.max(1, steps)
  const step = falloffPercentage / actualSteps
  const factor = 0.5
  const base = Math.pow(strength / factor, 1 / Math.max(1, actualSteps - 1))
  const mainPercentage = 100 - falloffPercentage

  const getBackdropFilter = (i: number) =>
    `blur(${(factor * base ** (actualSteps - i - 1)).toFixed(2)}px)`

  return (
    <div
      aria-hidden="true"
      {...props}
      style={{
        pointerEvents: 'none',
        transformOrigin: side,
        ...style,
      }}
    >
      <div className="absolute inset-0 size-full">
        {actualSteps > 1 && (
          <div
            className="absolute inset-0 z-[2]"
            style={{
              maskImage: `linear-gradient(to ${oppositeSide[side]}, rgba(0, 0, 0, 1) ${mainPercentage}%, rgba(0, 0, 0, 1) ${mainPercentage + step}%, rgba(0, 0, 0, 0) ${mainPercentage + step * 2}%)`,
              WebkitMaskImage: `linear-gradient(to ${oppositeSide[side]}, rgba(0, 0, 0, 1) ${mainPercentage}%, rgba(0, 0, 0, 1) ${mainPercentage + step}%, rgba(0, 0, 0, 0) ${mainPercentage + step * 2}%)`,
              backdropFilter: getBackdropFilter(1),
              WebkitBackdropFilter: getBackdropFilter(1),
            }}
          />
        )}
        {actualSteps > 2 &&
          Array.from({ length: actualSteps - 2 }).map((_, i) => {
            const mask = `linear-gradient(to ${oppositeSide[side]}, rgba(0, 0, 0, 0) ${mainPercentage + i * step}%, rgba(0, 0, 0, 1) ${mainPercentage + (i + 1) * step}%, rgba(0, 0, 0, 1) ${mainPercentage + (i + 2) * step}%, rgba(0, 0, 0, 0) ${mainPercentage + (i + 3) * step}%)`
            const filter = getBackdropFilter(i + 2)
            return (
              <div
                key={i}
                className="absolute inset-0"
                style={{
                  zIndex: i + 2,
                  maskImage: mask,
                  WebkitMaskImage: mask,
                  backdropFilter: filter,
                  WebkitBackdropFilter: filter,
                }}
              />
            )
          })}
        <div
          className={
            side === 'top'
              ? 'absolute -top-full left-0 size-full'
              : side === 'bottom'
                ? 'absolute -bottom-full left-0 size-full'
                : side === 'left'
                  ? 'absolute top-0 -left-full size-full'
                  : 'absolute top-0 -right-full size-full'
          }
          style={{
            boxShadow: `0 0 48px ${tint}, 0 0 88px ${tint}`,
          }}
        />
      </div>
    </div>
  )
}
