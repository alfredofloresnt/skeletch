import { DEFAULTS } from './constants'
import { drawImageCover, loadHtmlImage } from './fillImage'
import { ensureFontsForElements } from './fonts'
import { canvasPaintStyle, isVisiblePaint, toSolidCssColor } from './paint'
import { pathVerticesToD } from './pathGeometry'
import { shadowFilter, shadowRgba } from './shadow'
import {
  applyTextStyle,
  DEFAULT_FONT_SIZE,
  fontMetrics,
  lineHeightPx,
  measureLine,
  wrapTextLines,
} from './textMeasure'
import type { Artboard, Rect, WireElement } from './types'
import { createZip, type ZipEntry } from './zip'

type ImageCache = Map<string, HTMLImageElement>

function hasVisibleStroke(el: Pick<WireElement, 'stroke' | 'strokeWidth'>): boolean {
  const sw = el.strokeWidth || 0
  return sw > 0 && isVisiblePaint(el.stroke)
}

function paintFillImage(
  ctx: CanvasRenderingContext2D,
  el: WireElement,
  images: ImageCache,
  clip: () => void,
): void {
  const src = el.fillImage
  if (!src) return
  const img = images.get(src)
  if (!img) return
  ctx.save()
  clip()
  ctx.clip()
  drawImageCover(ctx, img, el.x, el.y, el.w, el.h)
  ctx.restore()
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r || 0, w / 2, h / 2)
  ctx.beginPath()
  if (radius <= 0) {
    ctx.rect(x, y, w, h)
    return
  }
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function paintTextLine(
  ctx: CanvasRenderingContext2D,
  line: string,
  x: number,
  baseline: number,
  manualSpacing: number,
): void {
  if (!manualSpacing) {
    ctx.fillText(line, x, baseline)
    return
  }
  // No native canvas letterSpacing: place characters one by one like CSS does.
  let cx = x
  for (const ch of line) {
    ctx.fillText(ch, cx, baseline)
    cx += ctx.measureText(ch).width + manualSpacing
  }
}

/** Mirrors TextWireElement: CSS line boxes (half-leading), pre-wrap, letter spacing, underline. */
function paintText(ctx: CanvasRenderingContext2D, el: WireElement): void {
  const fontSize = el.fontSize || DEFAULT_FONT_SIZE
  const lineH = lineHeightPx(el)
  const maxW = Math.max(el.w, 1)
  const maxH = Math.max(el.h, 1)
  const ta = el.textAlign || 'left'

  ctx.save()
  ctx.beginPath()
  ctx.rect(el.x, el.y, maxW, maxH)
  ctx.clip()

  ctx.fillStyle = toSolidCssColor(el.fill, '#1a1a1a')
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'
  const lines = wrapTextLines(ctx, el.text || 'Text', maxW, el)
  const manual = applyTextStyle(ctx, el)
  const { ascent, descent } = fontMetrics(ctx, el)
  const baselineOffset = (lineH - (ascent + descent)) / 2 + ascent
  const underlineOffset = Math.max(1, fontSize * 0.1)
  const underlineThickness = Math.max(1, fontSize / 16)

  const blockH = lines.length * lineH
  const vAlign = el.verticalAlign || 'top'
  let y = el.y
  if (vAlign === 'middle') y = el.y + Math.max(0, (maxH - blockH) / 2)
  if (vAlign === 'bottom') y = el.y + Math.max(0, maxH - blockH)

  for (const line of lines) {
    if (y >= el.y + maxH) break
    const width = measureLine(ctx, line, manual)
    let x = el.x
    if (ta === 'middle') x = el.x + (maxW - width) / 2
    if (ta === 'right') x = el.x + maxW - width
    const baseline = y + baselineOffset
    paintTextLine(ctx, line, x, baseline, manual)
    if (el.underline && width > 0) {
      ctx.fillRect(x, baseline + underlineOffset, width, underlineThickness)
    }
    y += lineH
  }
  ctx.restore()
}

/** Fill the box, then stroke centered on its edge (matches WireElement's centered stroke). */
function paintBorderBoxShape(
  ctx: CanvasRenderingContext2D,
  el: WireElement,
  shape: 'circle' | 'rect',
  images: ImageCache,
): void {
  const sw = el.strokeWidth || 0
  const fill = el.fill
  const strokeVisible = hasVisibleStroke(el)
  const box = { x: el.x, y: el.y, w: el.w, h: el.h }

  if (shape === 'circle') {
    const cx = el.x + el.w / 2
    const cy = el.y + el.h / 2
    ctx.beginPath()
    ctx.ellipse(cx, cy, el.w / 2, el.h / 2, 0, 0, Math.PI * 2)
    if (isVisiblePaint(fill) && !el.fillImage) {
      ctx.fillStyle = canvasPaintStyle(ctx, fill, box)
      ctx.fill()
    }
    paintFillImage(ctx, el, images, () => {
      ctx.beginPath()
      ctx.ellipse(cx, cy, el.w / 2, el.h / 2, 0, 0, Math.PI * 2)
    })
    if (strokeVisible) {
      ctx.beginPath()
      ctx.ellipse(cx, cy, el.w / 2, el.h / 2, 0, 0, Math.PI * 2)
      ctx.strokeStyle = canvasPaintStyle(ctx, el.stroke, box)
      ctx.lineWidth = sw
      ctx.stroke()
    }
    return
  }

  const r = el.cornerRadius || 0
  roundRect(ctx, el.x, el.y, el.w, el.h, r)
  if (isVisiblePaint(fill) && !el.fillImage) {
    ctx.fillStyle = canvasPaintStyle(ctx, fill, box)
    ctx.fill()
  }
  paintFillImage(ctx, el, images, () => roundRect(ctx, el.x, el.y, el.w, el.h, r))
  if (strokeVisible) {
    roundRect(ctx, el.x, el.y, el.w, el.h, r)
    ctx.strokeStyle = canvasPaintStyle(ctx, el.stroke, box)
    ctx.lineWidth = sw
    ctx.stroke()
  }
}

/** Match WireElement image: fill + radius, then ImagePlaceholder SVG (inset ~1%). */
function paintImage(ctx: CanvasRenderingContext2D, el: WireElement, images: ImageCache): void {
  const d = DEFAULTS.image
  const r = el.cornerRadius || 0
  const fill = el.fill ?? d.fill
  const box = { x: el.x, y: el.y, w: el.w, h: el.h }
  if (isVisiblePaint(fill) && !el.fillImage) {
    roundRect(ctx, el.x, el.y, el.w, el.h, r)
    ctx.fillStyle = canvasPaintStyle(ctx, fill, box)
    ctx.fill()
  }

  paintFillImage(ctx, el, images, () => roundRect(ctx, el.x, el.y, el.w, el.h, r))

  if (el.fillImage) return

  const sw = el.strokeWidth ?? d.strokeWidth
  const stroke = el.stroke ?? d.stroke
  if (!hasVisibleStroke({ stroke, strokeWidth: sw })) return

  const x1 = el.x + el.w * 0.01
  const y1 = el.y + el.h * 0.01
  const x2 = el.x + el.w * 0.99
  const y2 = el.y + el.h * 0.99

  ctx.save()
  if (r > 0) {
    roundRect(ctx, el.x, el.y, el.w, el.h, r)
    ctx.clip()
  }
  ctx.strokeStyle = toSolidCssColor(stroke)
  ctx.lineWidth = sw
  ctx.strokeRect(x1, y1, x2 - x1, y2 - y1)
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.moveTo(x2, y1)
  ctx.lineTo(x1, y2)
  ctx.stroke()
  ctx.restore()
}

function paintShape(ctx: CanvasRenderingContext2D, el: WireElement, images: ImageCache): void {
  ctx.save()
  ctx.globalAlpha = el.opacity ?? 1

  const rot = el.rotation || 0
  if (rot && el.type !== 'line') {
    const cx = el.x + el.w / 2
    const cy = el.y + el.h / 2
    ctx.translate(cx, cy)
    ctx.rotate((rot * Math.PI) / 180)
    ctx.translate(-cx, -cy)
  }

  if (el.type === 'text') {
    paintText(ctx, el)
    ctx.restore()
    return
  }

  if (el.type === 'line') {
    if (rot) {
      const cx = el.x + el.w / 2
      const cy = el.y + el.h / 2
      ctx.translate(cx, cy)
      ctx.rotate((rot * Math.PI) / 180)
      ctx.translate(-cx, -cy)
    }
    if (hasVisibleStroke(el)) {
      const x1 = el.x
      const y1 = el.y
      const x2 = el.x + el.w
      const y2 = el.y + el.h
      ctx.strokeStyle = canvasPaintStyle(ctx, el.stroke, {
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        w: Math.max(Math.abs(el.w), 1),
        h: Math.max(Math.abs(el.h), 1),
      })
      ctx.lineWidth = el.strokeWidth || 2
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.stroke()
    }
    ctx.restore()
    return
  }

  if (el.type === 'circle') {
    paintBorderBoxShape(ctx, el, 'circle', images)
    ctx.restore()
    return
  }

  if (el.type === 'triangle') {
    const sw = el.strokeWidth || 0
    const fill = el.fill
    const box = { x: el.x, y: el.y, w: el.w, h: el.h }
    const x1 = el.x + el.w / 2
    const y1 = el.y
    const x2 = el.x
    const y2 = el.y + el.h
    const x3 = el.x + el.w
    const y3 = el.y + el.h
    const trianglePath = () => {
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.lineTo(x3, y3)
      ctx.closePath()
    }
    trianglePath()
    if (isVisiblePaint(fill) && !el.fillImage) {
      ctx.fillStyle = canvasPaintStyle(ctx, fill, box)
      ctx.fill()
    }
    paintFillImage(ctx, el, images, trianglePath)
    if (hasVisibleStroke(el)) {
      trianglePath()
      ctx.strokeStyle = canvasPaintStyle(ctx, el.stroke, box)
      ctx.lineWidth = sw
      ctx.lineJoin = 'miter'
      ctx.stroke()
    }
    ctx.restore()
    return
  }

  if (el.type === 'image') {
    paintImage(ctx, el, images)
    ctx.restore()
    return
  }

  if (el.type === 'path') {
    const vertices = el.pathVertices || []
    const d = pathVerticesToD(vertices, Boolean(el.pathClosed))
    if (!d) {
      ctx.restore()
      return
    }
    const sw = el.strokeWidth || 0
    const fill = el.fill
    const sx = el.w / 100
    const sy = el.h / 100
    ctx.translate(el.x, el.y)
    ctx.scale(sx, sy)
    const path = new Path2D(d)
    const localBox = { x: 0, y: 0, w: 100, h: 100 }
    if (el.pathClosed && isVisiblePaint(fill)) {
      ctx.fillStyle = canvasPaintStyle(ctx, fill, localBox)
      ctx.fill(path)
    }
    if (hasVisibleStroke(el)) {
      // Match SVG vectorEffect="non-scaling-stroke"
      const avgScale = (Math.abs(sx) + Math.abs(sy)) / 2
      ctx.strokeStyle = canvasPaintStyle(ctx, el.stroke, localBox)
      ctx.lineWidth = sw / Math.max(avgScale, 0.001)
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.stroke(path)
    }
    ctx.restore()
    return
  }

  paintBorderBoxShape(ctx, el, 'rect', images)
  ctx.restore()
}

/**
 * Composite an element painted alone on `layer` with its shadows, so the shadow follows the
 * finished shape (fill + stroke) exactly like the CSS drop-shadow filter on the canvas.
 */
function drawLayerWithShadows(
  ctx: CanvasRenderingContext2D,
  layer: HTMLCanvasElement,
  el: WireElement,
  scale: number,
): void {
  // The layer is composited in device pixels, so shadow offsets and blur scale with the render.
  const shadows = (el.shadows || []).map((s) => ({ ...s, x: s.x * scale, y: s.y * scale, blur: s.blur * scale }))
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  if (typeof ctx.filter === 'string') {
    // The layer is already rotated, so offsets stay in artboard space (rotation 0).
    ctx.filter = shadowFilter(shadows) || 'none'
    ctx.drawImage(layer, 0, 0)
    ctx.restore()
    return
  }
  // No canvas filter support: draw each shadow alone by moving the layer out of view
  // and offsetting its shadow back into place, then the element on top.
  const away = layer.width + 1000
  for (const s of shadows) {
    ctx.shadowOffsetX = s.x + away
    ctx.shadowOffsetY = s.y
    ctx.shadowBlur = s.blur
    ctx.shadowColor = shadowRgba(s.color, s.opacity)
    ctx.drawImage(layer, -away, 0)
  }
  ctx.shadowColor = 'transparent'
  ctx.drawImage(layer, 0, 0)
  ctx.restore()
}

export type RenderOptions = {
  /** Artboard-local area to render; defaults to the whole artboard. */
  region?: Rect
  /** Output pixels per artboard px; defaults to 1. */
  scale?: number
}

async function renderArtboard(
  artboard: Artboard,
  elements: WireElement[],
  { region = { x: 0, y: 0, w: artboard.width, h: artboard.height }, scale = 1 }: RenderOptions = {},
): Promise<HTMLCanvasElement> {
  await ensureFontsForElements(elements)
  if (document.fonts?.ready) await document.fonts.ready

  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(region.w * scale))
  canvas.height = Math.max(1, Math.round(region.h * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not get canvas context')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const transform = [scale, 0, 0, scale, -region.x * scale, -region.y * scale] as const
  ctx.setTransform(...transform)

  const images: ImageCache = new Map()
  await Promise.all(
    elements.map(async (el) => {
      if (!el.fillImage || images.has(el.fillImage)) return
      try {
        images.set(el.fillImage, await loadHtmlImage(el.fillImage))
      } catch {
        /* skip broken image fills */
      }
    }),
  )

  let layer: HTMLCanvasElement | null = null
  const sorted = [...elements].sort((a, b) => a.z - b.z)
  for (const el of sorted) {
    if (!el.shadows?.length) {
      paintShape(ctx, el, images)
      continue
    }
    if (!layer) {
      layer = document.createElement('canvas')
      layer.width = canvas.width
      layer.height = canvas.height
    }
    const layerCtx = layer.getContext('2d')
    if (!layerCtx) throw new Error('Could not get canvas context')
    layerCtx.setTransform(1, 0, 0, 1, 0, 0)
    layerCtx.clearRect(0, 0, layer.width, layer.height)
    layerCtx.setTransform(...transform)
    paintShape(layerCtx, el, images)
    drawLayerWithShadows(ctx, layer, el, scale)
  }
  return canvas
}

function artboardSlug(artboard: Artboard): string {
  const slug = (artboard.name || 'artboard')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  return slug || 'artboard'
}

function artboardFileName(artboard: Artboard): string {
  return `skeletch-${artboardSlug(artboard)}-${artboard.width}x${artboard.height}.png`
}

function download(href: string, fileName: string): void {
  const link = document.createElement('a')
  link.download = fileName
  link.href = href
  link.click()
}

/** Render an artboard (or a region of it, at a scale) to a PNG data URL (no download). */
export async function renderArtboardPng(
  artboard: Artboard,
  elements: WireElement[],
  options?: RenderOptions,
): Promise<string> {
  const canvas = await renderArtboard(artboard, elements, options)
  return canvas.toDataURL('image/png')
}

export async function exportArtboardPng(
  artboard: Artboard,
  elements: WireElement[],
): Promise<void> {
  const canvas = await renderArtboard(artboard, elements)
  download(canvas.toDataURL('image/png'), artboardFileName(artboard))
}

/** Render each artboard to PNG and download them together as one .zip. */
export async function exportArtboardsZip(
  artboards: Artboard[],
  elements: WireElement[],
): Promise<void> {
  const entries: ZipEntry[] = []
  const used = new Set<string>()
  for (const artboard of artboards) {
    const canvas = await renderArtboard(
      artboard,
      elements.filter((el) => el.artboardId === artboard.id),
    )
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error(`Could not render ${artboard.name || 'artboard'}`)

    const base = artboardFileName(artboard).replace(/\.png$/, '')
    let name = `${base}.png`
    for (let n = 2; used.has(name); n++) name = `${base}-${n}.png`
    used.add(name)
    entries.push({ name, data: new Uint8Array(await blob.arrayBuffer()) })
  }

  const url = URL.createObjectURL(createZip(entries))
  download(url, `skeletch-artboards-${entries.length}.zip`)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
