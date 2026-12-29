/**
 * Self-built lightweight WebGL2 tiled & mipmap image renderer for imTage.
 * - Regular & high-res photos (<=8192px & <=16MP): uploaded once as WebGL2 texture + hardware mipmaps
 *   (LINEAR_MIPMAP_LINEAR minification, zero Chromium GpuImageDecodeCache stutter).
 * - Ultra-high-res local static photos (>8192px or >16MP, up to 256MiB / 300MP):
 *   renders HD overview texture underneath fixed 512x512 pyramid tiles (/v1/photos/{id}/tiles/{d}/{x}_{y}).
 *   Coarser & current tiles remain resident during drag/zoom (zero blur-back!).
 * - All magnifications (>100%) use smooth Catmull-Rom bicubic filtering in fragment shader.
 * - Anti-aliased 8px rounded corners (SDF) + soft drop shadow in fit mode, seamlessly expanding to full-bleed on zoom.
 */

import { hdPreviewUrl, tileUrl } from '@/lib/api/local'
import type { ViewerItem } from '@/lib/api/types'
import { hasDesktopIpc } from '@/lib/ipc'
import { clamp } from '@/lib/utils'
import type { RenderedImageRect, ViewerCamera } from './viewer-camera'
import { findViewerTrigger, type FrameRect, type InnerMediaBox } from './viewer-motion'

export type TileDivisor = 1 | 2 | 4 | 8 | 16

const TILE_SIZE = 512
const MAX_TILE_TEXTURES = 112 // ~112 MiB VRAM upper bound for 512x512 RGBA textures
const MAX_CONCURRENT_TILE_FETCHES = 6
const ORIGINAL_CACHE_MAX = 14
const SLIDE_TRANSITION_MS = 145

const CONTEXT_OPTIONS: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: true,
  powerPreference: 'high-performance',
}

// Allocate and link once while idle. A cold WebView2 driver can otherwise
// block the first few animation frames during LINK_STATUS checks.
let prepared: {
  canvas: HTMLCanvasElement
  gl: WebGL2RenderingContext
  shadow: WebGLProgram
  image: WebGLProgram
} | null = null

export function scheduleViewerWarmup() {
  if (!window.requestIdleCallback) return
  const id = window.requestIdleCallback(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const gl = canvas.getContext('webgl2', CONTEXT_OPTIONS)
    if (!gl) return
    const shadow = createProgram(gl, VERT_SRC, SHADOW_FRAG_SRC)
    const image = createProgram(gl, VERT_SRC, IMAGE_FRAG_SRC)
    if (shadow && image) prepared = { canvas, gl, shadow, image }
  })
  return () => {
    window.cancelIdleCallback(id)
    prepared = null
  }
}

export function takeViewerCanvas() {
  if (prepared && !prepared.gl.isContextLost()) return prepared.canvas
  prepared = null
  return document.createElement('canvas')
}

const VERT_SRC = `#version 300 es
precision highp float;
in vec2 a_pos;
uniform vec2 u_viewport;
uniform vec4 u_quadRect; // left, top, width, height in CSS px
out vec2 v_uv;
out vec2 v_screenPos;
void main() {
  v_uv = a_pos;
  vec2 pos = u_quadRect.xy + a_pos * u_quadRect.zw;
  v_screenPos = pos;
  vec2 ndc = (pos / u_viewport) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
}
`

const SHADOW_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_screenPos;
uniform vec4 u_imgRect;
uniform float u_radius;
uniform float u_opacity;
out vec4 fragColor;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  vec2 center = u_imgRect.xy + u_imgRect.zw * 0.5 + vec2(0.0, 22.0);
  vec2 halfSize = u_imgRect.zw * 0.5;
  float r = min(u_radius, min(halfSize.x, halfSize.y));
  float d = sdRoundedBox(v_screenPos - center, halfSize, r);
  float blur = 56.0;
  float alpha = exp(-max(d, 0.0) * max(d, 0.0) / (blur * blur * 0.52)) * 0.44 * u_opacity;
  fragColor = vec4(0.0, 0.0, 0.0, alpha);
}
`

const IMAGE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_screenPos;
uniform sampler2D u_tex;
uniform vec2 u_texSize;
uniform vec4 u_imgRect;
uniform float u_radius;
uniform float u_opacity;
uniform float u_bicubic;
out vec4 fragColor;

vec4 catmullRomWeights(float f) {
  float f2 = f * f;
  float f3 = f2 * f;
  return vec4(
    -0.5 * f3 + f2 - 0.5 * f,
     1.5 * f3 - 2.5 * f2 + 1.0,
    -1.5 * f3 + 2.0 * f2 + 0.5 * f,
     0.5 * f3 - 0.5 * f2
  );
}

vec4 sampleBicubic(vec2 uv) {
  vec2 texCoord = uv * u_texSize - 0.5;
  vec2 base = floor(texCoord);
  vec2 f = texCoord - base;
  vec4 wx = catmullRomWeights(f.x);
  vec4 wy = catmullRomWeights(f.y);
  ivec2 maxIdx = ivec2(u_texSize) - ivec2(1);

  vec4 sum = vec4(0.0);
  for (int j = -1; j <= 2; j++) {
    int iy = clamp(int(base.y) + j, 0, maxIdx.y);
    float wj = wy[j + 1];
    vec4 row = vec4(0.0);
    for (int i = -1; i <= 2; i++) {
      int ix = clamp(int(base.x) + i, 0, maxIdx.x);
      row += texelFetch(u_tex, ivec2(ix, iy), 0) * wx[i + 1];
    }
    sum += row * wj;
  }
  vec4 clamped = max(sum, vec4(0.0));
  clamped.a = clamp(clamped.a, 0.0, 1.0);
  clamped.rgb = min(clamped.rgb, vec3(clamped.a));
  return clamped;
}

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  vec4 color = u_bicubic > 0.5 ? sampleBicubic(v_uv) : texture(u_tex, v_uv);

  vec2 halfSize = u_imgRect.zw * 0.5;
  float r = min(u_radius, min(halfSize.x, halfSize.y));
  if (r > 0.05) {
    vec2 p = v_screenPos - (u_imgRect.xy + halfSize);
    float dist = sdRoundedBox(p, halfSize, r);
    float aa = max(fwidth(dist), 0.75);
    float mask = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, dist);
    color *= mask;
  }

  fragColor = color * u_opacity;
}
`

interface GpuTextureEntry {
  tex: WebGLTexture | null
  bitmap: ImageBitmap | HTMLImageElement | null
  w: number
  h: number
  hasMipmap: boolean
}

interface TileCacheEntry {
  key: string
  photoKey: string
  div: TileDivisor
  tx: number
  ty: number
  tex: WebGLTexture | null
  bitmap: ImageBitmap | null
  w: number
  h: number
  loadedAt: number
}

interface OriginalCacheEntry {
  url: string
  bitmap: ImageBitmap
  w: number
  h: number
  large: boolean
}

export interface StaticSlideSpec {
  item: ViewerItem
  pageKey: string
  displayWidth: number
  displayHeight: number
  thumbSrc: string
  previewSrc: string
  originalSrc: string
  slideDirection: number
  instant: boolean
  entryFlying: boolean
  entryFlipAspectLock: number | null
  contentVisible: boolean
}

export interface ExitSnapshot {
  outer: FrameRect
  inner: InnerMediaBox
  source: HTMLImageElement | ImageBitmap | HTMLCanvasElement | HTMLVideoElement | null
}

export interface StageTelemetry {
  renderer: 'webgl2' | 'canvas2d'
  tileMode: boolean
  ready: boolean
  tilesLoaded: number
  targetDiv: number
}

export function usesTilePyramid(item: ViewerItem, maxTextureDim = 8192): boolean {
  if (!hasDesktopIpc() || item.mode !== 'local' || item.animated) return false
  if (item.width <= 0 || item.height <= 0) return false
  if (!item.originalSrc.startsWith('/v1/photos/')) return false
  const fmt = item.format?.toLowerCase() || ''
  if (fmt && fmt !== 'jpeg' && fmt !== 'png' && fmt !== 'webp') return false
  const safeSide = Math.min(8192, maxTextureDim)
  return (
    item.width > safeSide ||
    item.height > safeSide ||
    item.width * item.height > 16_000_000 ||
    (item.bytes || 0) > 32 * 1024 * 1024
  )
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type)
  if (!sh) return null
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh)
    return null
  }
  return sh
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

function findMatchingWallImg({ item, pageKey, thumbSrc: src, previewSrc }: StaticSlideSpec): HTMLImageElement | null {
  const trigger = findViewerTrigger(item.key)
  const tile = trigger?.querySelector('img')
  const cardPage = trigger?.getAttribute('data-card-page')
  const isFirstPageMatch =
    item.mode === 'online' &&
    pageKey === `${item.key}-p0` &&
    ((item.pageCount ?? 1) <= 1 || !cardPage || cardPage === '1')
  if (
    tile?.complete &&
    tile.naturalWidth > 0 &&
    (tile.getAttribute('src') === src ||
      (item.thumbSrc && tile.getAttribute('src') === item.thumbSrc) ||
      isFirstPageMatch)
  ) {
    return tile
  }
  const candidates = [src, item.thumbSrc, previewSrc].filter(Boolean)
  for (const url of candidates) {
    const stripImg = document.querySelector<HTMLImageElement>(
      `:is([data-multipage-strip], .av-film-wrap) img[src="${CSS.escape(url)}"]`
    )
    if (stripImg && stripImg.complete && stripImg.naturalWidth > 0) {
      return stripImg
    }
  }
  return null
}

function fitRectToTextureAspect(
  rect: RenderedImageRect,
  texW: number,
  texH: number
): RenderedImageRect {
  if (!(texW > 1 && texH > 1 && rect.width > 1 && rect.height > 1)) return rect
  const texAspect = texW / texH
  const rectAspect = rect.width / rect.height
  if (Math.abs(texAspect / rectAspect - 1) <= 0.008) return rect
  let w = rect.width
  let h = rect.height
  if (texAspect > rectAspect) {
    h = w / texAspect
  } else {
    w = h * texAspect
  }
  return {
    ...rect,
    left: rect.left + (rect.width - w) * 0.5,
    top: rect.top + (rect.height - h) * 0.5,
    width: w,
    height: h,
  }
}

function closeBitmap(bm: ImageBitmap | HTMLImageElement | null | undefined) {
  if (bm && 'close' in bm && typeof bm.close === 'function') {
    try {
      bm.close()
    } catch {
      // ignore
    }
  }
}

interface OutgoingSlide {
  tex: WebGLTexture
  w: number
  h: number
  rect: RenderedImageRect
}

export class WebGLPhotoStage {
  private canvas: HTMLCanvasElement
  private camera: ViewerCamera
  private gl: WebGL2RenderingContext | null = null
  private ctx2d: CanvasRenderingContext2D | null = null
  private maxTexSize = 8192
  private maxAniso = 0
  private anisoExt: EXT_texture_filter_anisotropic | null = null

  private vao: WebGLVertexArrayObject | null = null
  private vbo: WebGLBuffer | null = null
  private shadowProg: WebGLProgram | null = null
  private imageProg: WebGLProgram | null = null
  private shadowLocs: Record<string, WebGLUniformLocation | null> = {}
  private imageLocs: Record<string, WebGLUniformLocation | null> = {}

  private spec: StaticSlideSpec | null = null
  private hidden = false
  private disposed = false
  private raf = 0
  private dirty = true
  private prevCamMoving = false

  // Current slide base texture (seeded synchronously from wall thumb, upgraded to HD overview or full original)
  private baseEntry: GpuTextureEntry | null = null
  private lastDrawnRect: RenderedImageRect | null = null
  private holdFrameUntil = 0
  private baseUrlLoaded = ''
  private deferredOriginal: { url: string; bitmap: ImageBitmap; w: number; h: number } | null = null
  private outgoing: OutgoingSlide | null = null
  private slideEnterStart = 0
  private slideEnterDir = 0

  // Tile pyramid state
  private tileMode = false
  private tilePhotoKey = ''
  private tileCache = new Map<string, TileCacheEntry>()
  private tileInflight = new Map<string, AbortController>()
  private tileFetchQueue: Array<{
    key: string
    url: string
    photoKey: string
    div: TileDivisor
    tx: number
    ty: number
    distSq: number
  }> = []
  private tileActiveFetches = 0
  private tileScheduleTimer = 0
  private lastTargetDiv: TileDivisor = 8

  // Main original/overview fetch controller + decoded LRU cache for fast re-visits
  private mainFetchAc: AbortController | null = null
  private originalCache = new Map<string, OriginalCacheEntry>()
  private neighborAc: AbortController | null = null

  private onLoadingChange: ((loading: boolean) => void) | null = null
  private onErrorChange: ((msg: string) => void) | null = null
  private onDimensions: ((pageKey: string, dims: { w: number; h: number }) => void) | null = null
  private onTelemetry: ((t: StageTelemetry) => void) | null = null
  private loadingTimer = 0
  private lastViewportW = 0
  private lastViewportH = 0
  private lastDpr = 0
  private unsubCamera: () => void

  constructor(
    canvas: HTMLCanvasElement,
    camera: ViewerCamera,
    callbacks: {
      onLoadingChange?: (loading: boolean) => void
      onErrorChange?: (msg: string) => void
      onDimensions?: (pageKey: string, dims: { w: number; h: number }) => void
      onTelemetry?: (t: StageTelemetry) => void
    } = {}
  ) {
    this.canvas = canvas
    this.camera = camera
    this.onLoadingChange = callbacks.onLoadingChange ?? null
    this.onErrorChange = callbacks.onErrorChange ?? null
    this.onDimensions = callbacks.onDimensions ?? null
    this.onTelemetry = callbacks.onTelemetry ?? null

    this.initContext()
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost, false)
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false)
    this.unsubCamera = this.camera.subscribe(() => {
      this.requestRender()
      if (this.tileMode && !this.hidden) {
        if (!this.camera.isAnimating()) {
          this.scheduleTileUpdate(this.camera.isDragging() ? 90 : 35)
        }
      }
    })
    this.startLoop()
  }

  private handleContextLost = (e: Event) => {
    e.preventDefault()
    this.gl = null
    this.ctx2d = this.canvas.getContext('2d')
    this.requestRender()
  }

  private handleContextRestored = () => {
    this.ctx2d = null
    this.initContext()
    if (this.baseEntry?.bitmap) {
      this.baseEntry.tex = this.uploadTexture(this.baseEntry.bitmap, true)
    }
    for (const tile of this.tileCache.values()) {
      if (tile.bitmap) tile.tex = this.uploadTexture(tile.bitmap, false)
    }
    this.requestRender()
  }

  private initContext() {
    const gl = this.canvas.getContext('webgl2', CONTEXT_OPTIONS)
    if (!gl) {
      this.gl = null
      this.ctx2d = this.canvas.getContext('2d')
      return
    }

    const warm = prepared?.gl === gl ? prepared : null
    if (warm) prepared = null
    const shadowProg = warm?.shadow ?? createProgram(gl, VERT_SRC, SHADOW_FRAG_SRC)
    const imageProg = warm?.image ?? createProgram(gl, VERT_SRC, IMAGE_FRAG_SRC)
    if (!shadowProg || !imageProg) {
      if (shadowProg) gl.deleteProgram(shadowProg)
      if (imageProg) gl.deleteProgram(imageProg)
      this.gl = null
      this.ctx2d = this.canvas.getContext('2d')
      return
    }

    this.gl = gl
    this.maxTexSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 8192
    this.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic')
    if (this.anisoExt) {
      this.maxAniso = Math.min(
        4,
        Number(gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 0
      )
    }

    this.shadowProg = shadowProg
    this.imageProg = imageProg
    this.shadowLocs = {
      u_viewport: gl.getUniformLocation(shadowProg, 'u_viewport'),
      u_quadRect: gl.getUniformLocation(shadowProg, 'u_quadRect'),
      u_imgRect: gl.getUniformLocation(shadowProg, 'u_imgRect'),
      u_radius: gl.getUniformLocation(shadowProg, 'u_radius'),
      u_opacity: gl.getUniformLocation(shadowProg, 'u_opacity'),
    }
    this.imageLocs = {
      u_viewport: gl.getUniformLocation(imageProg, 'u_viewport'),
      u_quadRect: gl.getUniformLocation(imageProg, 'u_quadRect'),
      u_imgRect: gl.getUniformLocation(imageProg, 'u_imgRect'),
      u_radius: gl.getUniformLocation(imageProg, 'u_radius'),
      u_opacity: gl.getUniformLocation(imageProg, 'u_opacity'),
      u_tex: gl.getUniformLocation(imageProg, 'u_tex'),
      u_texSize: gl.getUniformLocation(imageProg, 'u_texSize'),
      u_bicubic: gl.getUniformLocation(imageProg, 'u_bicubic'),
    }

    const vao = gl.createVertexArray()
    const vbo = gl.createBuffer()
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
      gl.STATIC_DRAW
    )
    const locImg = gl.getAttribLocation(imageProg, 'a_pos')
    if (locImg >= 0) {
      gl.enableVertexAttribArray(locImg)
      gl.vertexAttribPointer(locImg, 2, gl.FLOAT, false, 0, 0)
    }
    const locShadow = gl.getAttribLocation(shadowProg, 'a_pos')
    if (locShadow >= 0 && locShadow !== locImg) {
      gl.enableVertexAttribArray(locShadow)
      gl.vertexAttribPointer(locShadow, 2, gl.FLOAT, false, 0, 0)
    }
    gl.bindVertexArray(null)
    this.vao = vao
    this.vbo = vbo

    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1)
  }

  private uploadTexture(
    source: HTMLImageElement | ImageBitmap,
    generateMipmaps: boolean
  ): WebGLTexture | null {
    const gl = this.gl
    if (!gl) return null
    const tex = gl.createTexture()
    if (!tex) return null
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
      if (generateMipmaps) {
        gl.generateMipmap(gl.TEXTURE_2D)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
        if (this.anisoExt && this.maxAniso > 1) {
          gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso)
        }
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      }
    } catch {
      gl.deleteTexture(tex)
      return null
    }
    gl.bindTexture(gl.TEXTURE_2D, null)
    return tex
  }

  private deleteTex(tex: WebGLTexture | null) {
    if (tex && this.gl) {
      this.gl.deleteTexture(tex)
    }
  }

  private releaseOutgoing() {
    if (!this.outgoing) return
    this.deleteTex(this.outgoing.tex)
    this.outgoing = null
  }

  private releaseBase() {
    if (this.baseEntry) this.deleteTex(this.baseEntry.tex)
    this.baseEntry = null
    this.baseUrlLoaded = ''
    this.lastDrawnRect = null
  }

  private setBaseEntry(
    source: HTMLImageElement | ImageBitmap,
    w: number,
    h: number,
    urlKey: string
  ) {
    const prev = this.baseEntry
    const tex = this.uploadTexture(source, true)
    this.baseEntry = {
      tex,
      bitmap: source,
      w,
      h,
      hasMipmap: Boolean(tex),
    }
    this.baseUrlLoaded = urlKey
    if (prev) this.deleteTex(prev.tex)
    this.emitTelemetry()
    this.requestRender()
  }

  setHidden(hidden: boolean) {
    if (this.hidden === hidden) return
    this.hidden = hidden
    if (hidden) {
      this.abortMainFetch()
      this.abortAllTileFetches()
      this.releaseOutgoing()
      this.releaseBase()
      this.slideEnterStart = 0
      this.slideEnterDir = 0
      this.spec = null
      this.clearCanvas()
    } else if (this.spec?.contentVisible) {
      this.renderNow()
      if (this.tileMode) this.scheduleTileUpdate(40)
    }
  }

  private clearCanvas() {
    if (this.gl) {
      this.gl.clearColor(0, 0, 0, 0)
      this.gl.clear(this.gl.COLOR_BUFFER_BIT)
    } else if (this.ctx2d) {
      this.ctx2d.clearRect(0, 0, this.canvas.width, this.canvas.height)
    }
  }

  setSlide(spec: StaticSlideSpec, forceRetry = false) {
    const prevSpec = this.spec
    const pageChanged = !prevSpec || prevSpec.pageKey !== spec.pageKey || forceRetry
    this.spec = spec

    // Unblock any deferred original once entry FLIP lock drops
    if (
      !pageChanged &&
      this.deferredOriginal &&
      spec.entryFlipAspectLock === null
    ) {
      const def = this.deferredOriginal
      this.deferredOriginal = null
      this.setBaseEntry(def.bitmap, def.w, def.h, def.url)
      if (!this.tileMode) {
        this.onDimensions?.(spec.pageKey, { w: def.w, h: def.h })
      }
    }

    // If entry just finished flying, kick off full-res load now
    if (
      !pageChanged &&
      prevSpec?.entryFlying &&
      !spec.entryFlying &&
      !this.mainFetchAc &&
      !this.baseUrlLoaded.startsWith('full:')
    ) {
      this.startMainFetch(spec)
    }

    if (!pageChanged) {
      if (!this.baseEntry && spec.thumbSrc && spec.thumbSrc !== prevSpec.thumbSrc) {
        this.loadThumbImmediate(spec)
      }
      if (this.tileMode && spec.contentVisible && !this.hidden) {
        this.scheduleTileUpdate(40)
      }
      if (spec.contentVisible && !this.hidden && !prevSpec?.contentVisible) {
        this.renderNow()
      } else {
        this.requestRender()
      }
      return
    }

    // The camera already describes the incoming page. Transfer the previous
    // texture with its last rendered geometry instead of stretching it into
    // the new frame or uploading the entire bitmap again.
    this.releaseOutgoing()
    if (
      prevSpec &&
      prevSpec.pageKey !== spec.pageKey &&
      !spec.instant &&
      spec.slideDirection !== 0 &&
      this.baseEntry?.tex &&
      this.lastDrawnRect
    ) {
      this.outgoing = {
        tex: this.baseEntry.tex,
        w: this.baseEntry.w,
        h: this.baseEntry.h,
        rect: this.lastDrawnRect,
      }
      this.baseEntry.tex = null
      this.slideEnterStart = performance.now()
      this.slideEnterDir = spec.slideDirection
    } else {
      this.slideEnterStart = 0
      this.slideEnterDir = 0
    }

    this.abortMainFetch()
    this.abortAllTileFetches()
    // Never let a new page inherit the previous page's full-resolution
    // marker. It would suppress the new thumbnail on a slow or failed load.
    if (prevSpec?.pageKey !== spec.pageKey) {
      // For a burst or uncached online slide, keep the previous composited
      // pixels briefly while the incoming thumbnail decodes (zero dark blank flash).
      if (this.lastDrawnRect) this.holdFrameUntil = performance.now() + 260
      this.releaseBase()
    }
    this.deferredOriginal = null
    this.onErrorChange?.('')
    this.onLoadingChange?.(false)

    const nextTileMode = usesTilePyramid(spec.item, this.maxTexSize)
    this.tileMode = nextTileMode
    this.tilePhotoKey = nextTileMode ? `${spec.item.id}@${spec.item.localPhoto?.thumbnailVersion || 0}` : ''

    const targetUrl = this.resolveTargetUrl(spec, nextTileMode)
    const cached = targetUrl ? this.originalCache.get(targetUrl) : undefined
    if (cached) {
      const aspectMismatch =
        spec.entryFlipAspectLock !== null &&
        Math.abs(cached.w / cached.h / spec.entryFlipAspectLock - 1) > 0.04
      if (!aspectMismatch) {
        this.setBaseEntry(cached.bitmap, cached.w, cached.h, `full:${targetUrl}`)
        if (!nextTileMode) {
          this.onDimensions?.(spec.pageKey, { w: cached.w, h: cached.h })
        }
        if (nextTileMode && spec.contentVisible && !this.hidden) {
          this.scheduleTileUpdate(20)
        }
        return
      }
    }

    const wallImg = findMatchingWallImg(spec)
    if (wallImg) {
      this.setBaseEntry(wallImg, wallImg.naturalWidth, wallImg.naturalHeight, `thumb:${spec.thumbSrc}`)
      if (
        !nextTileMode &&
        spec.entryFlipAspectLock === null &&
        wallImg.naturalWidth > 1 &&
        wallImg.naturalHeight > 1
      ) {
        const imgAspect = wallImg.naturalWidth / wallImg.naturalHeight
        const metaAspect = Math.max(1, spec.displayWidth) / Math.max(1, spec.displayHeight)
        if (spec.displayWidth <= 1 || spec.displayHeight <= 1 || Math.abs(imgAspect / metaAspect - 1) > 0.008) {
          this.onDimensions?.(spec.pageKey, { w: wallImg.naturalWidth, h: wallImg.naturalHeight })
        }
      }
      if (spec.contentVisible && !this.hidden) this.renderNow()
    } else {
      this.emitTelemetry()
      this.requestRender()
      if (spec.thumbSrc || spec.item.thumbSrc || spec.previewSrc) this.loadThumbImmediate(spec)
    }

    if (!spec.entryFlying) {
      this.startMainFetch(spec)
    }
  }

  private resolveTargetUrl(spec: StaticSlideSpec, tileMode: boolean): string {
    if (tileMode) {
      return hdPreviewUrl(spec.item.id, spec.item.localPhoto?.thumbnailVersion)
    }
    return spec.originalSrc || spec.previewSrc || spec.thumbSrc
  }

  private loadThumbImmediate(spec: StaticSlideSpec) {
    const candidates = Array.from(
      new Set([spec.thumbSrc, spec.item.thumbSrc, spec.previewSrc].filter(Boolean))
    )
    if (candidates.length === 0) return
    const tryIdx = (idx: number) => {
      const url = candidates[idx]
      if (!url) return
      const img = new Image()
      img.decoding = 'sync'
      img.onload = () => {
        if (this.disposed || this.spec?.pageKey !== spec.pageKey) return
        if (this.baseUrlLoaded.startsWith('full:')) return
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          this.setBaseEntry(img, img.naturalWidth, img.naturalHeight, `thumb:${url}`)
          if (
            !this.tileMode &&
            this.spec.entryFlipAspectLock === null
          ) {
            const imgAspect = img.naturalWidth / img.naturalHeight
            const metaAspect = Math.max(1, this.spec.displayWidth) / Math.max(1, this.spec.displayHeight)
            if (
              this.spec.displayWidth <= 1 ||
              this.spec.displayHeight <= 1 ||
              Math.abs(imgAspect / metaAspect - 1) > 0.008
            ) {
              this.onDimensions?.(spec.pageKey, { w: img.naturalWidth, h: img.naturalHeight })
            }
          }
        }
      }
      img.onerror = () => {
        if (this.disposed || this.spec?.pageKey !== spec.pageKey) return
        if (idx + 1 < candidates.length) tryIdx(idx + 1)
      }
      img.src = url
    }
    tryIdx(0)
  }

  private abortMainFetch() {
    window.clearTimeout(this.loadingTimer)
    this.loadingTimer = 0
    if (this.mainFetchAc) {
      this.mainFetchAc.abort()
      this.mainFetchAc = null
    }
  }

  private async fetchBitmap(url: string, signal: AbortSignal): Promise<ImageBitmap> {
    const res = await fetch(url, { signal })
    if (!res.ok) {
      let msg = res.status === 404 ? '原图丢失' : '暂时无法读取原图'
      try {
        const j = (await res.json()) as { error?: string }
        if (j?.error) msg = j.error
      } catch {
        // ignore
      }
      throw new Error(msg)
    }
    const blob = await res.blob()
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const bm = await createImageBitmap(blob)
    if (signal.aborted) {
      closeBitmap(bm)
      throw new DOMException('Aborted', 'AbortError')
    }
    // Guard against exceeding GPU MAX_TEXTURE_SIZE on rare oversized online originals
    if (bm.width > this.maxTexSize || bm.height > this.maxTexSize) {
      const ratio = Math.min(this.maxTexSize / bm.width, this.maxTexSize / bm.height)
      const rw = Math.max(1, Math.round(bm.width * ratio))
      const rh = Math.max(1, Math.round(bm.height * ratio))
      closeBitmap(bm)
      const scaled = await createImageBitmap(blob, {
        resizeWidth: rw,
        resizeHeight: rh,
        resizeQuality: 'high',
      })
      if (signal.aborted) {
        closeBitmap(scaled)
        throw new DOMException('Aborted', 'AbortError')
      }
      return scaled
    }
    return bm
  }

  private storeOriginalCache(url: string, entry: OriginalCacheEntry) {
    const prev = this.originalCache.get(url)
    if (prev && prev.bitmap !== entry.bitmap) {
      if (this.baseEntry?.bitmap !== prev.bitmap) closeBitmap(prev.bitmap)
    }
    this.originalCache.delete(url)
    this.originalCache.set(url, entry)
    const limit = entry.large ? 2 : ORIGINAL_CACHE_MAX
    while (this.originalCache.size > limit) {
      const oldestKey = this.originalCache.keys().next().value
      if (!oldestKey || oldestKey === url) break
      const old = this.originalCache.get(oldestKey)
      this.originalCache.delete(oldestKey)
      if (old && this.baseEntry?.bitmap !== old.bitmap) {
        closeBitmap(old.bitmap)
      }
    }
  }

  private startMainFetch(spec: StaticSlideSpec) {
    this.abortMainFetch()
    const tileMode = this.tileMode
    const targetUrl = this.resolveTargetUrl(spec, tileMode)
    if (!targetUrl) return

    const ac = new AbortController()
    this.mainFetchAc = ac
    this.loadingTimer = window.setTimeout(() => {
      if (!ac.signal.aborted && this.spec?.pageKey === spec.pageKey) {
        this.onLoadingChange?.(true)
      }
    }, 240)

    void (async () => {
      try {
        const bm = await this.fetchBitmap(targetUrl, ac.signal)
        if (this.disposed || ac.signal.aborted || this.spec?.pageKey !== spec.pageKey) {
          closeBitmap(bm)
          return
        }
        window.clearTimeout(this.loadingTimer)
        this.loadingTimer = 0
        this.onLoadingChange?.(false)
        this.onErrorChange?.('')

        this.storeOriginalCache(targetUrl, {
          url: targetUrl,
          bitmap: bm,
          w: bm.width,
          h: bm.height,
          large: tileMode,
        })

        const curSpec = this.spec
        const aspectMismatch =
          curSpec?.entryFlipAspectLock !== null &&
          curSpec?.entryFlipAspectLock !== undefined &&
          Math.abs(bm.width / bm.height / curSpec.entryFlipAspectLock - 1) > 0.04

        if (aspectMismatch) {
          this.deferredOriginal = { url: `full:${targetUrl}`, bitmap: bm, w: bm.width, h: bm.height }
        } else {
          this.setBaseEntry(bm, bm.width, bm.height, `full:${targetUrl}`)
          if (!tileMode) {
            this.onDimensions?.(spec.pageKey, { w: bm.width, h: bm.height })
          }
        }

        if (tileMode && curSpec.contentVisible && !this.hidden) {
          this.scheduleTileUpdate(10)
        }
      } catch (err) {
        if (ac.signal.aborted || (err as Error)?.name === 'AbortError') return
        window.clearTimeout(this.loadingTimer)
        this.loadingTimer = 0
        this.onLoadingChange?.(false)
        if (this.spec?.pageKey === spec.pageKey) {
          const message = err instanceof DOMException && err.name === 'InvalidStateError'
            ? '原图解码失败，文件可能已损坏或格式不受支持'
            : (err as Error)?.message || '加载原图失败'
          this.onErrorChange?.(message)
        }
      } finally {
        if (this.mainFetchAc === ac) this.mainFetchAc = null
      }
    })()
  }

  preloadNeighbors(
    urls: Array<{ url: string; thumbUrl?: string; width: number; height: number; large?: boolean }>,
    skip: boolean
  ) {
    if (this.neighborAc) {
      this.neighborAc.abort()
      this.neighborAc = null
    }
    if (skip || this.tileMode || urls.length === 0) return

    const ac = new AbortController()
    this.neighborAc = ac
    const timer = window.setTimeout(() => {
      // Immediately pre-warm lightweight neighbor thumbnails so rapid online switching
      // never hits a cold-decode blank frame.
      for (const n of urls) {
        if (n.thumbUrl) {
          const pre = new Image()
          pre.decoding = 'async'
          pre.src = n.thumbUrl
        }
      }
      void (async () => {
        for (const n of urls) {
          if (ac.signal.aborted || this.disposed) return
          if (n.large || !n.url || this.originalCache.has(n.url)) continue
          try {
            const bm = await this.fetchBitmap(n.url, ac.signal)
            if (ac.signal.aborted || this.disposed || this.originalCache.has(n.url)) {
              closeBitmap(bm)
              continue
            }
            this.storeOriginalCache(n.url, {
              url: n.url,
              bitmap: bm,
              w: bm.width,
              h: bm.height,
              large: false,
            })
          } catch {
            // ignore speculative errors
          }
          await new Promise<void>((r) => requestAnimationFrame(() => r()))
        }
      })()
    }, 340)

    ac.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
  }

  // =========================================================================
  // Fixed 512x512 Tile Pyramid Management
  // =========================================================================

  private chooseTargetDivisor(rect: RenderedImageRect, dpr: number): TileDivisor | null {
    const natW = Math.max(1, rect.natW)
    const natH = Math.max(1, rect.natH)
    const dispPhysW = rect.width * dpr
    const dispPhysH = rect.height * dpr
    // If HD overview (up to 2560px) already covers the rendered physical resolution, tiles aren't needed yet.
    const overviewLoaded = Boolean(this.baseEntry && this.baseUrlLoaded.startsWith('full:'))
    if (overviewLoaded && this.baseEntry) {
      if (dispPhysW <= this.baseEntry.w * 1.04 && dispPhysH <= this.baseEntry.h * 1.04) {
        return null
      }
    } else if (dispPhysW <= 2560 && dispPhysH <= 2560) {
      return null
    }
    const density = dispPhysW / natW
    if (density <= 0.08 && Math.max(natW, natH) > 12000) return 16
    if (density <= 0.14) return 8
    if (density <= 0.28) return 4
    if (density <= 0.56) return 2
    return 1
  }

  private scheduleTileUpdate(delayMs: number) {
    window.clearTimeout(this.tileScheduleTimer)
    this.tileScheduleTimer = window.setTimeout(() => {
      this.tileScheduleTimer = 0
      this.syncVisibleTiles()
    }, delayMs)
  }

  private abortAllTileFetches() {
    window.clearTimeout(this.tileScheduleTimer)
    this.tileScheduleTimer = 0
    this.tileFetchQueue.length = 0
    for (const ac of this.tileInflight.values()) ac.abort()
    this.tileInflight.clear()
  }

  private syncVisibleTiles() {
    if (this.disposed || this.hidden || !this.tileMode || !this.spec || !this.spec.contentVisible) {
      return
    }
    const spec = this.spec
    const rect = this.camera.getImageRect()
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    const vw = window.innerWidth || 1160
    const vh = window.innerHeight || 811
    const targetDiv = this.chooseTargetDivisor(rect, dpr)
    if (!targetDiv) {
      this.tileFetchQueue.length = 0
      return
    }
    this.lastTargetDiv = targetDiv

    const levelW = Math.ceil(rect.natW / targetDiv)
    const levelH = Math.ceil(rect.natH / targetDiv)
    const maxTx = Math.ceil(levelW / TILE_SIZE)
    const maxTy = Math.ceil(levelH / TILE_SIZE)

    const visL = Math.max(0, rect.left)
    const visT = Math.max(0, rect.top)
    const visR = Math.min(vw, rect.left + rect.width)
    const visB = Math.min(vh, rect.top + rect.height)
    if (visR <= visL + 1 || visB <= visT + 1) return

    const pxL = ((visL - rect.left) / rect.width) * levelW
    const pxT = ((visT - rect.top) / rect.height) * levelH
    const pxR = ((visR - rect.left) / rect.width) * levelW
    const pxB = ((visB - rect.top) / rect.height) * levelH

    const tx0 = clamp(Math.floor(pxL / TILE_SIZE), 0, maxTx - 1)
    const ty0 = clamp(Math.floor(pxT / TILE_SIZE), 0, maxTy - 1)
    const tx1 = clamp(Math.ceil(pxR / TILE_SIZE) - 1, tx0, maxTx - 1)
    const ty1 = clamp(Math.ceil(pxB / TILE_SIZE) - 1, ty0, maxTy - 1)

    const wantedKeys = new Set<string>()
    const queue: typeof this.tileFetchQueue = []
    const centerTx = (tx0 + tx1) * 0.5
    const centerTy = (ty0 + ty1) * 0.5
    const photoKey = this.tilePhotoKey
    const tv = spec.item.localPhoto?.thumbnailVersion

    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const key = `${photoKey}|d${targetDiv}|${tx}_${ty}`
        wantedKeys.add(key)
        const hit = this.tileCache.get(key)
        if (hit) {
          // Touch LRU
          this.tileCache.delete(key)
          this.tileCache.set(key, hit)
          continue
        }
        if (this.tileInflight.has(key)) continue
        const dx = tx - centerTx
        const dy = ty - centerTy
        queue.push({
          key,
          url: tileUrl(spec.item.id, tv, targetDiv, tx, ty),
          photoKey,
          div: targetDiv,
          tx,
          ty,
          distSq: dx * dx + dy * dy,
        })
      }
    }

    // Abort offscreen/stale inflight tile requests immediately
    for (const [k, ac] of this.tileInflight.entries()) {
      if (!wantedKeys.has(k)) {
        ac.abort()
        this.tileInflight.delete(k)
      }
    }

    queue.sort((a, b) => a.distSq - b.distSq)
    this.tileFetchQueue = queue
    this.pumpTileQueue()
  }

  private pumpTileQueue() {
    while (this.tileActiveFetches < MAX_CONCURRENT_TILE_FETCHES && this.tileFetchQueue.length > 0) {
      const job = this.tileFetchQueue.shift()!
      if (job.photoKey !== this.tilePhotoKey) continue
      if (this.tileCache.has(job.key) || this.tileInflight.has(job.key)) continue

      const ac = new AbortController()
      this.tileInflight.set(job.key, ac)
      this.tileActiveFetches += 1

      void (async () => {
        try {
          const res = await fetch(job.url, { signal: ac.signal })
          if (!res.ok || ac.signal.aborted) return
          const blob = await res.blob()
          if (ac.signal.aborted || this.disposed) return
          const bm = await createImageBitmap(blob)
          if (ac.signal.aborted || this.disposed || job.photoKey !== this.tilePhotoKey) {
            closeBitmap(bm)
            return
          }
          const tex = this.uploadTexture(bm, true)
          const entry: TileCacheEntry = {
            key: job.key,
            photoKey: job.photoKey,
            div: job.div,
            tx: job.tx,
            ty: job.ty,
            tex,
            bitmap: this.gl ? null : bm,
            w: bm.width,
            h: bm.height,
            loadedAt: performance.now(),
          }
          if (this.gl) closeBitmap(bm)
          this.insertTileCache(entry)
          this.emitTelemetry()
          this.requestRender()
        } catch {
          // ignore aborted or transient tile failure; overview stays visible underneath
        } finally {
          this.tileActiveFetches = Math.max(0, this.tileActiveFetches - 1)
          if (this.tileInflight.get(job.key) === ac) {
            this.tileInflight.delete(job.key)
          }
          if (!this.disposed) this.pumpTileQueue()
        }
      })()
    }
  }

  private insertTileCache(entry: TileCacheEntry) {
    const prev = this.tileCache.get(entry.key)
    if (prev) {
      this.deleteTex(prev.tex)
      closeBitmap(prev.bitmap)
      this.tileCache.delete(entry.key)
    }
    this.tileCache.set(entry.key, entry)
    while (this.tileCache.size > MAX_TILE_TEXTURES) {
      const oldestKey = this.tileCache.keys().next().value
      if (!oldestKey || oldestKey === entry.key) break
      const old = this.tileCache.get(oldestKey)
      this.tileCache.delete(oldestKey)
      if (old) {
        this.deleteTex(old.tex)
        closeBitmap(old.bitmap)
      }
    }
  }

  private emitTelemetry() {
    let tilesLoaded = 0
    if (this.tileMode && this.tilePhotoKey) {
      for (const t of this.tileCache.values()) {
        if (t.photoKey === this.tilePhotoKey) tilesLoaded += 1
      }
    }
    this.onTelemetry?.({
      renderer: this.gl ? 'webgl2' : 'canvas2d',
      tileMode: this.tileMode,
      ready: Boolean(this.baseEntry),
      tilesLoaded,
      targetDiv: this.lastTargetDiv,
    })
  }

  // =========================================================================
  // Exit FLIP Snapshot Bridge (0px crop-morphing exit at any zoom!)
  // =========================================================================

  captureExitSnapshot(): ExitSnapshot | null {
    if (!this.baseEntry) return null
    const rect = this.camera.getImageRect()
    const vw = window.innerWidth || 1160
    const vh = window.innerHeight || 811
    const left = Math.max(0, rect.left)
    const top = Math.max(0, rect.top)
    const width = Math.min(vw, rect.left + rect.width) - left
    const height = Math.min(vh, rect.top + rect.height) - top
    if (width <= 0 || height <= 0 || rect.width <= 0 || rect.height <= 0) return null

    return {
      outer: {
        left,
        top,
        width,
        height,
        borderRadius: rect.borderRadius,
      },
      inner: {
        x: rect.left - left,
        y: rect.top - top,
        width: rect.width,
        height: rect.height,
      },
      source: this.baseEntry?.bitmap ?? null,
    }
  }

  // =========================================================================
  // Render Loop (60-240Hz WebGL2 / Canvas2D Fallback)
  // =========================================================================

  requestRender() {
    this.dirty = true
  }

  /** Synchronously render one frame right now (used on entry FLIP handoff to eliminate 1-frame gaps). */
  renderNow() {
    if (this.disposed) return
    this.dirty = false
    this.renderFrame(performance.now())
  }

  private startLoop() {
    const tick = (now: number) => {
      if (this.disposed) return
      const wasMoving = this.prevCamMoving
      const camMoving = this.camera.step(now)
      this.prevCamMoving = camMoving
      if (wasMoving && !camMoving && this.tileMode && !this.hidden) {
        this.scheduleTileUpdate(10)
      }
      const slideAnim = Boolean(this.outgoing || this.slideEnterStart > 0)
      if (camMoving || slideAnim || this.dirty) {
        this.dirty = false
        this.renderFrame(now)
      }
      this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  private ensureCanvasSize(): { vw: number; vh: number; dpr: number } {
    const vw = window.innerWidth || 1160
    const vh = window.innerHeight || 811
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    if (vw !== this.lastViewportW || vh !== this.lastViewportH || dpr !== this.lastDpr) {
      this.lastViewportW = vw
      this.lastViewportH = vh
      this.lastDpr = dpr
      this.canvas.width = Math.max(1, Math.round(vw * dpr))
      this.canvas.height = Math.max(1, Math.round(vh * dpr))
    }
    return { vw, vh, dpr }
  }

  private renderFrame(now: number) {
    if (!this.baseEntry && this.spec?.contentVisible && now < this.holdFrameUntil) {
      this.requestRender()
      return
    }
    this.holdFrameUntil = 0
    const { vw, vh, dpr } = this.ensureCanvasSize()
    if (this.hidden || !this.spec || !this.spec.contentVisible) {
      this.clearCanvas()
      return
    }

    // Slide transition progress
    let inOpacity = 1
    let inOffsetX = 0
    let outOpacity = 0
    let outOffsetX = 0
    if (this.slideEnterStart > 0) {
      const elapsed = now - this.slideEnterStart
      const t = clamp(elapsed / SLIDE_TRANSITION_MS, 0, 1)
      const ease = 1 - Math.pow(1 - t, 3.2)
      inOpacity = ease
      inOffsetX = this.slideEnterDir * 26 * (1 - ease)
      // If the incoming online slide's base texture hasn't decoded yet, hold the outgoing
      // slide gently dimmed up to 1200ms instead of dropping to an abrupt empty dark void!
      const holdPending = !this.baseEntry && elapsed < 1200
      outOpacity = holdPending ? Math.max(0.32, 1 - ease) : 1 - ease
      outOffsetX = -this.slideEnterDir * 26 * ease
      if (t >= 1 && !holdPending) {
        this.slideEnterStart = 0
        this.slideEnterDir = 0
        this.releaseOutgoing()
      }
    }

    const baseRect = this.camera.getImageRect()
    const rawImgRect: RenderedImageRect =
      inOffsetX === 0 ? baseRect : { ...baseRect, left: baseRect.left + inOffsetX }
    // Ironclad anti-stretch guard: NEVER stretch baseEntry.tex into a mismatched rect aspect!
    const imgRect: RenderedImageRect =
      this.baseEntry
        ? fitRectToTextureAspect(rawImgRect, this.baseEntry.w, this.baseEntry.h)
        : rawImgRect
    if (this.baseEntry) this.lastDrawnRect = imgRect

    const gl = this.gl
    if (!gl || !this.imageProg || !this.shadowProg || !this.vao) {
      this.renderCanvas2dFallback(vw, vh, dpr, imgRect, inOpacity)
      return
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindVertexArray(this.vao)

    // 1. Outgoing slide (crossfade)
    if (this.outgoing && this.outgoing.tex && outOpacity > 0.01) {
      const oRect = { ...this.outgoing.rect, left: this.outgoing.rect.left + outOffsetX }
      this.drawShadow(gl, vw, vh, oRect, outOpacity)
      this.drawTexturedQuad(
        gl,
        vw,
        vh,
        oRect,
        oRect,
        this.outgoing.tex,
        this.outgoing.w,
        this.outgoing.h,
        outOpacity,
        dpr
      )
    }

    // 2. Incoming / Active slide
    if (this.baseEntry?.tex) {
      this.drawShadow(gl, vw, vh, imgRect, inOpacity)
      this.drawTexturedQuad(
        gl,
        vw,
        vh,
        imgRect,
        imgRect,
        this.baseEntry.tex,
        this.baseEntry.w,
        this.baseEntry.h,
        inOpacity,
        dpr
      )
    }

    // 3. Tile pyramid overlay (drawn coarsest -> finest so cached tiles NEVER flash blur on drag/zoom)
    if (this.tileMode && this.tilePhotoKey && inOpacity > 0.05) {
      const targetDiv = this.chooseTargetDivisor(imgRect, dpr) ?? this.lastTargetDiv
      const activeTiles: TileCacheEntry[] = []
      for (const tile of this.tileCache.values()) {
        if (tile.photoKey === this.tilePhotoKey && tile.tex && tile.div >= targetDiv) {
          activeTiles.push(tile)
        }
      }
      // Coarser divisor first (e.g. 8 -> 4 -> 2 -> 1)
      activeTiles.sort((a, b) => b.div - a.div)
      for (const tile of activeTiles) {
        const levelW = Math.ceil(imgRect.natW / tile.div)
        const levelH = Math.ceil(imgRect.natH / tile.div)
        const x0 = imgRect.left + ((tile.tx * TILE_SIZE) / levelW) * imgRect.width
        const y0 = imgRect.top + ((tile.ty * TILE_SIZE) / levelH) * imgRect.height
        const x1 =
          imgRect.left + (Math.min((tile.tx + 1) * TILE_SIZE, levelW) / levelW) * imgRect.width
        const y1 =
          imgRect.top + (Math.min((tile.ty + 1) * TILE_SIZE, levelH) / levelH) * imgRect.height
        if (x1 < 0 || y1 < 0 || x0 > vw || y0 > vh) continue
        this.drawTexturedQuad(
          gl,
          vw,
          vh,
          imgRect,
          { left: x0, top: y0, width: x1 - x0, height: y1 - y0 },
          tile.tex!,
          tile.w,
          tile.h,
          inOpacity,
          dpr
        )
      }
    }

    gl.bindVertexArray(null)
  }

  private drawShadow(
    gl: WebGL2RenderingContext,
    vw: number,
    vh: number,
    imgRect: RenderedImageRect,
    opacity: number
  ) {
    if (!this.shadowProg || imgRect.zoomScale > 1.2) return
    const shadowFade =
      imgRect.zoomScale <= 1.03 ? 1 : clamp(1 - (imgRect.zoomScale - 1.03) / 0.17, 0, 1)
    if (shadowFade <= 0.01) return
    const pad = 110
    gl.useProgram(this.shadowProg)
    gl.uniform2f(this.shadowLocs.u_viewport, vw, vh)
    gl.uniform4f(
      this.shadowLocs.u_quadRect,
      imgRect.left - pad,
      imgRect.top - pad + 20,
      imgRect.width + pad * 2,
      imgRect.height + pad * 2
    )
    gl.uniform4f(this.shadowLocs.u_imgRect, imgRect.left, imgRect.top, imgRect.width, imgRect.height)
    gl.uniform1f(this.shadowLocs.u_radius, imgRect.borderRadius)
    gl.uniform1f(this.shadowLocs.u_opacity, opacity * shadowFade)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  private drawTexturedQuad(
    gl: WebGL2RenderingContext,
    vw: number,
    vh: number,
    imgRect: RenderedImageRect,
    quadRect: { left: number; top: number; width: number; height: number },
    tex: WebGLTexture,
    texW: number,
    texH: number,
    opacity: number,
    dpr: number
  ) {
    if (!this.imageProg) return
    // Smooth Catmull-Rom bicubic magnification whenever displayed pixels exceed texels
    const magRatio = Math.max(
      (quadRect.width * dpr) / Math.max(1, texW),
      (quadRect.height * dpr) / Math.max(1, texH)
    )
    const useBicubic = magRatio > 1.04 ? 1.0 : 0.0

    gl.useProgram(this.imageProg)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.uniform1i(this.imageLocs.u_tex, 0)
    gl.uniform2f(this.imageLocs.u_viewport, vw, vh)
    gl.uniform4f(
      this.imageLocs.u_quadRect,
      quadRect.left,
      quadRect.top,
      quadRect.width,
      quadRect.height
    )
    gl.uniform4f(this.imageLocs.u_imgRect, imgRect.left, imgRect.top, imgRect.width, imgRect.height)
    gl.uniform2f(this.imageLocs.u_texSize, texW, texH)
    gl.uniform1f(this.imageLocs.u_radius, imgRect.borderRadius)
    gl.uniform1f(this.imageLocs.u_opacity, opacity)
    gl.uniform1f(this.imageLocs.u_bicubic, useBicubic)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  private renderCanvas2dFallback(
    vw: number,
    vh: number,
    dpr: number,
    imgRect: RenderedImageRect,
    opacity: number
  ) {
    const ctx = this.ctx2d
    if (!ctx) return
    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, vw, vh)
    ctx.globalAlpha = opacity
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    if (this.baseEntry?.bitmap) {
      ctx.drawImage(
        this.baseEntry.bitmap,
        imgRect.left,
        imgRect.top,
        imgRect.width,
        imgRect.height
      )
    }
    ctx.restore()
  }

  dispose() {
    this.disposed = true
    if (this.raf) cancelAnimationFrame(this.raf)
    this.unsubCamera()
    this.abortMainFetch()
    this.abortAllTileFetches()
    if (this.neighborAc) this.neighborAc.abort()
    this.releaseOutgoing()

    this.releaseBase()
    if (this.deferredOriginal) {
      closeBitmap(this.deferredOriginal.bitmap)
      this.deferredOriginal = null
    }
    for (const entry of this.originalCache.values()) {
      closeBitmap(entry.bitmap)
    }
    this.originalCache.clear()

    for (const tile of this.tileCache.values()) {
      this.deleteTex(tile.tex)
      closeBitmap(tile.bitmap)
    }
    this.tileCache.clear()

    if (this.gl) {
      if (this.vao) this.gl.deleteVertexArray(this.vao)
      if (this.vbo) this.gl.deleteBuffer(this.vbo)
      if (this.shadowProg) this.gl.deleteProgram(this.shadowProg)
      if (this.imageProg) this.gl.deleteProgram(this.imageProg)
    }
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost)
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored)
  }
}
