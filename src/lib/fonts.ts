import {
  DEFAULT_FONT_FAMILY,
  fontEntry,
  sanitizeFontFamily,
  type FontEntry,
} from './fontCatalog'
import type { LayoutPart } from './types'

export {
  DEFAULT_FONT_FAMILY,
  FONT_CATALOG,
  FONT_CATEGORIES,
  fontEntry,
  isKnownFont,
  sanitizeFontFamily,
  type FontCategory,
  type FontEntry,
} from './fontCatalog'

const SANS = 'system-ui, sans-serif'

function resolveFamily(family?: string): string {
  return sanitizeFontFamily(family) || DEFAULT_FONT_FAMILY
}

/** CSS font-family value: the family (quoted) followed by a generic fallback. */
export function fontStack(family?: string): string {
  const name = resolveFamily(family)
  const entry = fontEntry(name)
  if (entry?.family === 'System UI') return entry.fallback
  return `"${entry?.family ?? name}", ${entry?.fallback ?? SANS}`
}

/** Snap a weight to the closest one the family ships (unknown families keep it as is). */
export function nearestWeight(family: string | undefined, weight: number): number {
  const entry = fontEntry(resolveFamily(family))
  if (!entry || entry.source === 'system') return weight
  return entry.weights.reduce((best, w) =>
    Math.abs(w - weight) < Math.abs(best - weight) ? w : best,
  )
}

const CSS2 = 'https://fonts.googleapis.com/css2'
const LOAD_TIMEOUT_MS = 6000

const sheets = new Map<string, Promise<void>>()

function cssFamilyParam(family: string): string {
  return encodeURIComponent(family).replace(/%20/g, '+')
}

function catalogSheetUrl(entry: FontEntry): string {
  const name = cssFamilyParam(entry.family)
  const { weights } = entry
  if (weights.length === 1 && weights[0] === 400 && !entry.italics) {
    return `${CSS2}?family=${name}&display=swap`
  }
  const axes = entry.italics
    ? `ital,wght@${[0, 1].flatMap((i) => weights.map((w) => `${i},${w}`)).join(';')}`
    : `wght@${weights.join(';')}`
  return `${CSS2}?family=${name}:${axes}&display=swap`
}

/** Inject a stylesheet once; resolves when it loads or fails (never rejects). */
function injectSheet(url: string): Promise<void> {
  const existing = sheets.get(url)
  if (existing) return existing
  const promise = new Promise<void>((resolve) => {
    // Already in the page (index.html, or a copy of this module from before a hot reload).
    if ([...document.styleSheets].some((sheet) => sheet.href === url)) {
      resolve()
      return
    }
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = url
    link.dataset.skeletchFont = ''
    link.onload = () => resolve()
    link.onerror = () => resolve()
    document.head.appendChild(link)
  })
  sheets.set(url, promise)
  return promise
}

function withTimeout(promise: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, LOAD_TIMEOUT_MS)
    promise.then(
      () => {
        window.clearTimeout(timer)
        resolve()
      },
      () => {
        window.clearTimeout(timer)
        resolve()
      },
    )
  })
}

/**
 * Lazily load a family from Google Fonts and wait until the requested face is usable.
 * Catalog families get one stylesheet with all their weights; other names are tried as
 * Google families on a best-effort basis. Never rejects: a missing font just falls back.
 */
export function ensureFontLoaded(family?: string, weight = 400, italic = false): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve()
  const name = resolveFamily(family)
  const entry = fontEntry(name)
  const sheetsToLoad: Promise<void>[] = []
  if (entry?.source === 'google') {
    sheetsToLoad.push(injectSheet(catalogSheetUrl(entry)))
  } else if (!entry) {
    // Unknown face list: the plain request works for any real family; the exact
    // variant may 400 for families without it, which just leaves that face synthesized.
    const param = cssFamilyParam(name)
    sheetsToLoad.push(injectSheet(`${CSS2}?family=${param}&display=swap`))
    if (weight !== 400 || italic) {
      sheetsToLoad.push(
        injectSheet(`${CSS2}?family=${param}:ital,wght@${italic ? 1 : 0},${weight}&display=swap`),
      )
    }
  }
  const run = async () => {
    await Promise.all(sheetsToLoad)
    if (!document.fonts?.load) return
    const face = `${italic ? 'italic ' : ''}${weight} 16px "${entry?.family ?? name}"`
    await document.fonts.load(face)
  }
  return withTimeout(run())
}

/**
 * Whether a face of the family is loaded (call after `ensureFontLoaded`). `document.fonts.check`
 * cannot tell: it answers true for a family no stylesheet defines. System families count as there.
 */
export function isFontAvailable(family?: string): boolean {
  if (typeof document === 'undefined' || !document.fonts) return true
  const name = resolveFamily(family)
  const entry = fontEntry(name)
  if (entry?.source === 'system') return true
  const wanted = (entry?.family ?? name).toLowerCase()
  for (const face of document.fonts) {
    if (face.status === 'loaded' && face.family.replace(/^["']|["']$/g, '').toLowerCase() === wanted) {
      return true
    }
  }
  return false
}

type FontUser = Pick<LayoutPart, 'type' | 'fontFamily' | 'fontWeight' | 'italic'>

/** Load every face the text elements use (deduplicated). */
export function ensureFontsForElements(elements: FontUser[]): Promise<void> {
  const faces = new Map<string, [string | undefined, number, boolean]>()
  for (const el of elements) {
    if (el.type !== 'text') continue
    const weight = el.fontWeight ?? 400
    const italic = Boolean(el.italic)
    const key = `${resolveFamily(el.fontFamily)}|${weight}|${italic}`
    if (!faces.has(key)) faces.set(key, [el.fontFamily, weight, italic])
  }
  return Promise.all(
    [...faces.values()].map(([family, weight, italic]) => ensureFontLoaded(family, weight, italic)),
  ).then(() => undefined)
}

export type Typography = Pick<
  LayoutPart,
  'fontFamily' | 'fontWeight' | 'italic' | 'underline' | 'lineHeight' | 'letterSpacing'
>

function finiteIn(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return value >= min && value <= max ? value : undefined
}

/** Valid typography fields only; absent or invalid values are left out (never defaulted). */
export function sanitizeTypography(raw: Partial<Record<keyof Typography, unknown>>): Typography {
  const out: Typography = {}
  const fontFamily = sanitizeFontFamily(raw.fontFamily)
  if (fontFamily) out.fontFamily = fontFamily
  const fontWeight = finiteIn(raw.fontWeight, 100, 900)
  if (fontWeight != null) out.fontWeight = Math.round(fontWeight)
  if (raw.italic === true) out.italic = true
  if (raw.underline === true) out.underline = true
  const lineHeight = finiteIn(raw.lineHeight, 0.5, 5)
  if (lineHeight != null) out.lineHeight = lineHeight
  const letterSpacing = finiteIn(raw.letterSpacing, -50, 200)
  if (letterSpacing != null) out.letterSpacing = letterSpacing
  return out
}
