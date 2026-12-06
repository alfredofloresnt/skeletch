import { ATOMIC_TYPES, fail, type AgentState, type Params } from './agentShared'
import { ensureFontLoaded, isFontAvailable, isKnownFont, sanitizeFontFamily } from './fonts'
import { normalizeColor, normalizePaint } from './paint'
import { measureTextBlock } from './textMeasure'
import type { AtomicType, DesignVariableType, ElementShadow, PathVertex, WireElement } from './types'

/** Fields an agent may set on an element (id / z / artboardId are handled by each command). */
export const ELEMENT_FIELDS = [
  'type',
  'name',
  'x',
  'y',
  'w',
  'h',
  'rotation',
  'fill',
  'fillImage',
  'stroke',
  'strokeWidth',
  'opacity',
  'cornerRadius',
  'shadows',
  'text',
  'fontSize',
  'textAlign',
  'verticalAlign',
  'fontFamily',
  'fontWeight',
  'italic',
  'underline',
  'lineHeight',
  'letterSpacing',
  'pathClosed',
  'pathVertices',
  'groupId',
  'groupName',
  'groupKind',
  'fillVar',
  'fontSizeVar',
  'cornerRadiusVar',
  'locked',
] as const

export type AutoSize = 'both' | 'height'

export const PAINT_SYNTAX =
  '"#rrggbb" (#rgb and rgb(r, g, b) are normalized), "transparent", ' +
  '"linear-gradient(180deg, #ffffff 0%, #000000 100%)" or "radial-gradient(circle, #ffffff 0%, #000000 100%)" ' +
  '(exactly two hex stops); for translucency use opacity'

type Checked = {
  patch: Partial<WireElement>
  autoSize?: AutoSize
  warnings: string[]
}

function finite(where: string, key: string, value: unknown, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${where}.${key} must be a finite number`)
  if (value < min || value > max) {
    const range = max === Infinity ? `≥ ${min}` : min === -Infinity ? `≤ ${max}` : `between ${min} and ${max}`
    fail(`${where}.${key} must be ${range} (got ${value})`)
  }
  return value
}

function bool(where: string, key: string, value: unknown): boolean {
  if (typeof value !== 'boolean') fail(`${where}.${key} must be true or false`)
  return value
}

function text(where: string, key: string, value: unknown): string {
  if (typeof value !== 'string') fail(`${where}.${key} must be a string`)
  return value
}

function oneOf<T extends string>(where: string, key: string, value: unknown, options: readonly T[]): T {
  if (!options.includes(value as T)) fail(`${where}.${key} must be one of ${options.join(', ')}`)
  return value as T
}

export function checkPaint(where: string, key: string, value: unknown): string {
  if (typeof value !== 'string') fail(`${where}.${key} must be a paint string: ${PAINT_SYNTAX}`)
  const paint = normalizePaint(value)
  if (!paint) fail(`${where}.${key} "${value}" is not a valid paint. Use ${PAINT_SYNTAX}.`)
  return paint
}

export function checkHexColor(where: string, value: unknown): string {
  const color = typeof value === 'string' ? normalizeColor(value) : null
  if (!color || color === 'transparent') {
    fail(`${where} "${String(value)}" is not a color. Use "#rrggbb" (#rgb and rgb(r, g, b) are normalized).`)
  }
  return color
}

function checkShadows(where: string, value: unknown): ElementShadow[] {
  if (!Array.isArray(value)) fail(`${where}.shadows must be an array of { x, y, blur, color, opacity }`)
  return value.map((raw, i) => {
    const at = `${where}.shadows[${i}]`
    if (!raw || typeof raw !== 'object') fail(`${at} must be an object { x, y, blur, color, opacity }`)
    const s = raw as Params
    const unknown = Object.keys(s).filter((k) => !['x', 'y', 'blur', 'color', 'opacity'].includes(k))
    if (unknown.length) fail(`${at}: unknown field ${unknown.map((k) => `"${k}"`).join(', ')}; shadows take x, y, blur, color, opacity`)
    return {
      x: finite(at, 'x', s.x ?? 0),
      y: finite(at, 'y', s.y ?? 4),
      blur: finite(at, 'blur', s.blur ?? 12, 0),
      color: checkHexColor(`${at}.color`, s.color ?? '#000000'),
      opacity: finite(at, 'opacity', s.opacity ?? 0.25, 0, 1),
    }
  })
}

function checkPoint(at: string, raw: unknown): { x: number; y: number } {
  if (!raw || typeof raw !== 'object') fail(`${at} must be { x, y }`)
  const p = raw as Params
  return { x: finite(at, 'x', p.x), y: finite(at, 'y', p.y) }
}

function checkVertices(where: string, value: unknown): PathVertex[] {
  if (!Array.isArray(value) || value.length < 2) fail(`${where}.pathVertices must be an array of at least two { x, y, in?, out? }`)
  return value.map((raw, i) => {
    const at = `${where}.pathVertices[${i}]`
    const v = raw as Params
    const vertex: PathVertex = checkPoint(at, v)
    if (v?.in != null) vertex.in = checkPoint(`${at}.in`, v.in)
    if (v?.out != null) vertex.out = checkPoint(`${at}.out`, v.out)
    return vertex
  })
}

function checkVariable(
  state: AgentState,
  where: string,
  key: string,
  value: unknown,
  type: DesignVariableType,
): string | null {
  if (value === null) return null
  if (typeof value !== 'string') fail(`${where}.${key} must be a variable id or null`)
  const variable = state.variables.find((v) => v.id === value)
  if (variable?.type === type) return value
  const fitting = state.variables.filter((v) => v.type === type)
  const options = fitting.length
    ? `${type} variables: ${fitting.map((v) => `${v.id} (${v.name})`).join(', ')}`
    : `there are no ${type} variables yet; create one with set_variable`
  if (variable) fail(`${where}.${key}: variable "${value}" is a ${variable.type} variable, not ${type}; ${options}`)
  fail(`${where}.${key}: unknown variable "${value}"; ${options}`)
}

/**
 * Validate one element input and return the patch it describes. Unknown fields, bad paints,
 * out-of-range numbers and dangling variable ids are errors naming the field and the fix.
 * `extra` lists keys the command handles itself (id, z, artboardId…).
 */
export function checkElementInput(
  state: AgentState,
  raw: unknown,
  where: string,
  extra: readonly string[],
): Checked {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${where} must be an object`)
  const input = raw as Params
  const allowed = new Set<string>([...ELEMENT_FIELDS, ...extra, 'autoSize'])
  const unknown = Object.keys(input).filter((k) => !allowed.has(k))
  if (unknown.length) {
    fail(
      `${where}: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
        `Valid fields: ${[...allowed].join(', ')}`,
    )
  }

  const patch: Record<string, unknown> = {}
  const warnings: string[] = []
  for (const key of ELEMENT_FIELDS) {
    if (!(key in input)) continue
    const value = input[key]
    switch (key) {
      case 'type':
        patch.type = oneOf(where, key, value, ATOMIC_TYPES)
        break
      case 'name':
      case 'text':
      case 'groupName':
      case 'groupKind':
        patch[key] = text(where, key, value)
        break
      case 'groupId':
        patch.groupId = value === null ? null : text(where, key, value)
        break
      case 'x':
      case 'y':
      case 'w':
      case 'h':
      case 'rotation':
        patch[key] = finite(where, key, value)
        break
      case 'strokeWidth':
      case 'cornerRadius':
        patch[key] = finite(where, key, value, 0)
        break
      case 'opacity':
        patch.opacity = finite(where, key, value, 0, 1)
        break
      case 'fontSize':
        patch.fontSize = finite(where, key, value, 1, 1000)
        break
      case 'fontWeight':
        patch.fontWeight = Math.round(finite(where, key, value, 100, 900))
        break
      case 'lineHeight':
        patch.lineHeight = finite(where, key, value, 0.5, 5)
        break
      case 'letterSpacing':
        patch.letterSpacing = finite(where, key, value, -50, 200)
        break
      case 'fill':
      case 'stroke':
        patch[key] = checkPaint(where, key, value)
        break
      case 'fillImage':
        if (value !== null && (typeof value !== 'string' || !value.startsWith('data:image/'))) {
          fail(`${where}.fillImage must be a "data:image/…" URL or null`)
        }
        patch.fillImage = value
        break
      case 'shadows':
        patch.shadows = checkShadows(where, value)
        break
      case 'textAlign':
        patch.textAlign = oneOf(where, key, value, ['left', 'middle', 'right'] as const)
        break
      case 'verticalAlign':
        patch.verticalAlign = oneOf(where, key, value, ['top', 'middle', 'bottom'] as const)
        break
      case 'italic':
      case 'underline':
      case 'locked':
      case 'pathClosed':
        patch[key] = bool(where, key, value)
        break
      case 'pathVertices':
        patch.pathVertices = checkVertices(where, value)
        break
      case 'fontFamily': {
        const family = sanitizeFontFamily(value)
        if (!family) fail(`${where}.fontFamily must be a font family name, e.g. "Inter"`)
        if (family !== value) warnings.push(`${where}.fontFamily "${String(value)}" was cleaned to "${family}"`)
        patch.fontFamily = family
        break
      }
      case 'fillVar':
        patch.fillVar = checkVariable(state, where, key, value, 'color')
        break
      case 'fontSizeVar':
      case 'cornerRadiusVar':
        patch[key] = checkVariable(state, where, key, value, 'number')
        break
    }
  }
  const autoSize = input.autoSize == null ? undefined : oneOf(where, 'autoSize', input.autoSize, ['both', 'height'] as const)
  return { patch: patch as Partial<WireElement>, autoSize, warnings }
}

/** Checks that need the element's final type: positive sizes, text-only autoSize. */
export function checkFinalElement(el: WireElement, where: string, autoSize?: AutoSize) {
  if (el.type !== 'line' && (!(el.w > 0) || !(el.h > 0))) {
    fail(`${where}: ${el.type} needs w and h > 0 (got ${el.w}×${el.h}); only lines may have a zero or negative size`)
  }
  if (autoSize && el.type !== 'text') fail(`${where}.autoSize only applies to text elements (this is a ${el.type})`)
}

const fontWarned = new Set<string>()

/** Load the fonts of these text elements; warn about families outside the catalog or that did not load. */
export async function loadFontsWithWarnings(elements: WireElement[]): Promise<string[]> {
  const warnings: string[] = []
  const families = new Map<string, WireElement>()
  for (const el of elements) {
    if (el.type === 'text' && el.fontFamily && !families.has(el.fontFamily)) families.set(el.fontFamily, el)
  }
  await Promise.all(
    elements
      .filter((el) => el.type === 'text')
      .map((el) => ensureFontLoaded(el.fontFamily, el.fontWeight ?? 400, Boolean(el.italic))),
  )
  for (const family of families.keys()) {
    if (isKnownFont(family)) continue
    if (!isFontAvailable(family)) {
      warnings.push(
        `fontFamily "${family}" did not load from Google Fonts, so it renders in a fallback face; ` +
          'check the spelling or pick a family from the guide',
      )
    } else if (!fontWarned.has(family)) {
      fontWarned.add(family)
      warnings.push(`fontFamily "${family}" is not in the catalog; it loaded from Google Fonts`)
    }
  }
  return warnings
}

/** One-pass slack so DOM layout never wraps a line the canvas measured as fitting. */
const WIDTH_SLACK = 2

/**
 * Fit a text box to its content (font must be loaded). "both" sets w to the unwrapped width,
 * "height" keeps w and wraps. With `anchor` the box keeps its textAlign / verticalAlign edge.
 */
export function fitTextBox(el: WireElement, mode: AutoSize, { anchor = false } = {}): WireElement {
  const content = el.text || 'Text'
  const w = mode === 'both' ? Math.max(1, measureTextBlock(content, el).width + WIDTH_SLACK) : el.w
  const h = Math.max(1, measureTextBlock(content, el, w).height)
  let { x, y } = el
  if (anchor) {
    if (el.textAlign === 'middle') x += (el.w - w) / 2
    if (el.textAlign === 'right') x += el.w - w
    if (el.verticalAlign === 'middle') y += (el.h - h) / 2
    if (el.verticalAlign === 'bottom') y += el.h - h
    x = Math.round(x)
    y = Math.round(y)
  }
  return { ...el, x, y, w, h }
}

export function isAtomicType(value: unknown): value is AtomicType {
  return ATOMIC_TYPES.includes(value as AtomicType)
}
