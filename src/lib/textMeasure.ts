import { fontStack } from './fonts'
import type { LayoutPart } from './types'

export type TextStyle = Pick<
  LayoutPart,
  'fontSize' | 'fontFamily' | 'fontWeight' | 'italic' | 'lineHeight' | 'letterSpacing'
>

export const DEFAULT_FONT_SIZE = 16
export const DEFAULT_FONT_WEIGHT = 400
export const DEFAULT_LINE_HEIGHT = 1.2

export function fontSizeOf(style: TextStyle): number {
  return style.fontSize || DEFAULT_FONT_SIZE
}

/** Line box height in px (fontSize × lineHeight), the step between wrapped lines. */
export function lineHeightPx(style: TextStyle): number {
  return fontSizeOf(style) * (style.lineHeight || DEFAULT_LINE_HEIGHT)
}

/** Canvas `font` shorthand for the style (same family stack the DOM uses). */
export function canvasFont(style: TextStyle): string {
  const italic = style.italic ? 'italic ' : ''
  const weight = style.fontWeight || DEFAULT_FONT_WEIGHT
  return `${italic}${weight} ${fontSizeOf(style)}px ${fontStack(style.fontFamily)}`
}

const nativeLetterSpacing =
  typeof CanvasRenderingContext2D !== 'undefined' &&
  'letterSpacing' in CanvasRenderingContext2D.prototype

/**
 * Set font and letter spacing on the context. Returns the spacing the caller must add by
 * hand (0 when the canvas applies it natively, like CSS: after every character).
 */
export function applyTextStyle(ctx: CanvasRenderingContext2D, style: TextStyle): number {
  ctx.font = canvasFont(style)
  const spacing = style.letterSpacing || 0
  if (nativeLetterSpacing) {
    ctx.letterSpacing = `${spacing}px`
    return 0
  }
  return spacing
}

/** Width of one line as painted, including letter spacing. Call after `applyTextStyle`. */
export function measureLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  manualSpacing: number,
): number {
  const w = ctx.measureText(text).width
  return manualSpacing ? w + manualSpacing * [...text].length : w
}

/**
 * Match CSS `white-space: pre-wrap; word-break: break-word`: break on "\n", wrap on spaces,
 * then mid-word if a word alone is too wide. Applies the style to `ctx` first.
 */
export function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  style: TextStyle,
): string[] {
  const manual = applyTextStyle(ctx, style)
  const fits = (s: string) => measureLine(ctx, s, manual) <= maxWidth
  const lines: string[] = []
  for (const paragraph of String(text).split('\n')) {
    if (!paragraph) {
      lines.push('')
      continue
    }
    let line = ''
    for (const word of paragraph.split(' ')) {
      const next = line ? `${line} ${word}` : word
      if (fits(next)) {
        line = next
        continue
      }
      if (line) lines.push(line)
      if (fits(word)) {
        line = word
        continue
      }
      let chunk = ''
      for (const ch of word) {
        const trial = chunk + ch
        if (chunk && !fits(trial)) {
          lines.push(chunk)
          chunk = ch
        } else {
          chunk = trial
        }
      }
      line = chunk
    }
    if (line) lines.push(line)
  }
  return lines
}

/**
 * Ascent / descent of the font's content area, which CSS centers inside each line box
 * (the half-leading). Falls back to typical ratios where the metrics are unavailable.
 */
export function fontMetrics(
  ctx: CanvasRenderingContext2D,
  style: TextStyle,
): { ascent: number; descent: number } {
  const size = fontSizeOf(style)
  const m = ctx.measureText('Mg')
  const ascent = m.fontBoundingBoxAscent
  const descent = m.fontBoundingBoxDescent
  if (Number.isFinite(ascent) && Number.isFinite(descent) && ascent + descent > 0) {
    return { ascent, descent }
  }
  return { ascent: size * 0.9, descent: size * 0.25 }
}

let measureCtx: CanvasRenderingContext2D | null = null

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx
  if (typeof document === 'undefined') return null
  measureCtx = document.createElement('canvas').getContext('2d')
  return measureCtx
}

/**
 * Size of a text block as both renderers lay it out. Synchronous: load the font first
 * (`ensureFontLoaded`) or the fallback face gets measured. Without `maxWidth` lines only
 * break on "\n".
 */
export function measureTextBlock(
  text: string,
  style: TextStyle,
  maxWidth?: number,
): { width: number; height: number; lines: string[] } {
  const ctx = getMeasureContext()
  const lines =
    ctx && maxWidth != null && maxWidth > 0
      ? wrapTextLines(ctx, text, maxWidth, style)
      : String(text).split('\n')
  let width = 0
  if (ctx) {
    const manual = applyTextStyle(ctx, style)
    for (const line of lines) width = Math.max(width, measureLine(ctx, line, manual))
  }
  return {
    width: Math.ceil(width),
    height: Math.ceil(lines.length * lineHeightPx(style)),
    lines,
  }
}
