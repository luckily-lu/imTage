// Soft photo-derived accent & aura extraction (Afilmory WCAG contrast clamping adapted for darkroom viewer)

const DARK_BG_LUMINANCE = 0.0115 // #141416 relative luminance

function srgbToLinear(c: number): number {
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
}

function contrastOnDark(r: number, g: number, b: number): number {
  const lum = relativeLuminance(r, g, b)
  return (Math.max(lum, DARK_BG_LUMINANCE) + 0.05) / (Math.min(lum, DARK_BG_LUMINANCE) + 0.05)
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

/**
 * Clamp RGB accent to a soft, gallery-safe contrast band (2.4 - 4.6 against #141416)
 * so the viewer aura & hairline tints gently harmonize with the photo without overpowering it.
 */
function clampAccentContrast(r: number, g: number, b: number): string {
  let cr = r
  let cg = g
  let cb = b
  // Gently desaturate extreme neon values toward silver
  const avg = (cr + cg + cb) / 3
  cr = cr * 0.78 + avg * 0.22
  cg = cg * 0.78 + avg * 0.22
  cb = cb * 0.78 + avg * 0.22

  for (let i = 0; i < 18; i++) {
    const ratio = contrastOnDark(cr, cg, cb)
    if (ratio >= 2.4 && ratio <= 4.6) break
    if (ratio < 2.4) {
      cr = cr + (235 - cr) * 0.16
      cg = cg + (235 - cg) * 0.16
      cb = cb + (235 - cb) * 0.16
    } else {
      cr *= 0.88
      cg *= 0.88
      cb *= 0.88
    }
  }
  return rgbToHex(cr, cg, cb)
}

const accentCache = new Map<string, { accent: string; auraDataUrl: string }>()
const MAX_CACHE = 48

export async function deriveViewerPalette(src: string): Promise<{ accent: string; auraDataUrl: string } | null> {
  if (!src) return null
  const hit = accentCache.get(src)
  if (hit) return hit

  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.decoding = 'async'
    img.onload = () => {
      try {
        const sample = document.createElement('canvas')
        sample.width = 24
        sample.height = 24
        const sctx = sample.getContext('2d', { willReadFrequently: true })
        if (!sctx) {
          resolve(null)
          return
        }
        sctx.drawImage(img, 0, 0, 24, 24)
        const data = sctx.getImageData(0, 0, 24, 24).data
        let rSum = 0
        let gSum = 0
        let bSum = 0
        let weightSum = 0

        for (let i = 0; i < data.length; i += 4) {
          const r = data[i]
          const g = data[i + 1]
          const b = data[i + 2]
          const max = Math.max(r, g, b)
          const min = Math.min(r, g, b)
          const sat = max === 0 ? 0 : (max - min) / max
          const luma = (r + g + b) / 3
          // Prefer chromatic midtones over pure black/white borders
          const w = 0.2 + sat * 1.6 + (luma > 25 && luma < 235 ? 0.5 : 0)
          rSum += r * w
          gSum += g * w
          bSum += b * w
          weightSum += w
        }

        const accent =
          weightSum > 0
            ? clampAccentContrast(rSum / weightSum, gSum / weightSum, bSum / weightSum)
            : '#a1a1aa'

        // Keep this tiny PNG on the CPU. A first-use GPU readback can stall WebView2.
        const aura = document.createElement('canvas')
        aura.width = 16
        aura.height = 16
        const actx = aura.getContext('2d', { willReadFrequently: true })
        let auraDataUrl = ''
        if (actx) {
          actx.imageSmoothingEnabled = true
          actx.imageSmoothingQuality = 'medium'
          actx.drawImage(sample, 0, 0, 16, 16)
          auraDataUrl = aura.toDataURL('image/png')
        }

        const result = { accent, auraDataUrl }
        if (accentCache.size >= MAX_CACHE) {
          const oldest = accentCache.keys().next().value
          if (oldest) accentCache.delete(oldest)
        }
        accentCache.set(src, result)
        resolve(result)
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = src
  })
}
