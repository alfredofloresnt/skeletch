import { DEFAULTS, ELEMENT_TYPES } from './constants'
import { ensureFontsForElements } from './fonts'
import { getBounds, rotatedAabb } from './geometry'
import { measureTextBlock } from './textMeasure'
import type {
  Artboard,
  AtomicType,
  CustomComponentDef,
  DesignVariable,
  Rect,
  WireElement,
} from './types'

/** The slice of editor state the agent can read and replace. */
export interface AgentState {
  artboards: Artboard[]
  activeArtboardId: string
  snapOn: boolean
  elements: WireElement[]
  variables: DesignVariable[]
  components: CustomComponentDef[]
  selectedIds: string[]
}

/** Bring an area of an artboard into the user's view (the whole artboard without rect). */
export type Reveal = { artboardId: string; rect?: Rect }

export interface AgentOutcome {
  result: unknown
  /** New state to apply. */
  next?: AgentState
  /** Whether applying `next` changes the document (and so records an undo step). */
  mutates?: boolean
  /** Step the editor's history instead of applying a state. */
  history?: 'undo' | 'redo'
  reveal?: Reveal
}

export type Params = Record<string, unknown>

export const ATOMIC_TYPES: AtomicType[] = [...ELEMENT_TYPES.map((t) => t.type), 'image']

/**
 * What add_elements fills in for omitted fields: the editor's defaults, except that text starts
 * top-left aligned like CSS (the editor centers text it places on click). Compact records omit
 * exactly these values.
 */
export function elementDefaults(type: AtomicType) {
  const d = DEFAULTS[type]
  return type === 'text' ? { ...d, textAlign: 'left' as const, verticalAlign: 'top' as const } : d
}

export class AgentCommandError extends Error {}

export function fail(message: string): never {
  throw new AgentCommandError(message)
}

export function str(params: Params, key: string, required: true): string
export function str(params: Params, key: string, required?: false): string | undefined
export function str(params: Params, key: string, required = false): string | undefined {
  const value = params[key]
  if (value == null || value === '') {
    if (required) fail(`Missing "${key}"`)
    return undefined
  }
  if (typeof value !== 'string') fail(`"${key}" must be a string`)
  return value
}

export function num(params: Params, key: string): number | undefined {
  const value = params[key]
  if (value == null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`"${key}" must be a finite number`)
  return value
}

export function idList(params: Params, key = 'ids'): string[] {
  const value = params[key]
  if (!Array.isArray(value) || !value.length) fail(`"${key}" must be a non-empty array of ids`)
  return value.map(String)
}

export function requireArtboard(state: AgentState, id: string | undefined): Artboard {
  const board = id
    ? state.artboards.find((ab) => ab.id === id)
    : state.artboards.find((ab) => ab.id === state.activeArtboardId) || state.artboards[0]
  if (!board) {
    fail(`No artboard "${id}". Artboards: ${state.artboards.map((ab) => `${ab.id} (${ab.name})`).join(', ')}`)
  }
  return board
}

/**
 * Elements named by `ids`, where each entry is an element id or a group id (all its members).
 * Document order, no duplicates; unknown entries are an error.
 */
export function resolveIds(state: AgentState, ids: string[]): WireElement[] {
  const byId = new Set(state.elements.map((el) => el.id))
  const wanted = new Set<string>()
  const missing: string[] = []
  for (const id of ids) {
    if (byId.has(id)) {
      wanted.add(id)
      continue
    }
    const members = state.elements.filter((el) => el.groupId === id)
    if (!members.length) missing.push(id)
    for (const el of members) wanted.add(el.id)
  }
  if (missing.length) {
    fail(`Unknown ids: ${missing.join(', ')}. Pass element ids or group ids (get_document lists both).`)
  }
  return state.elements.filter((el) => wanted.has(el.id))
}

/** The one artboard all `elements` sit on, or an error naming the tool's intent. */
export function singleArtboard(state: AgentState, elements: WireElement[], what: string): Artboard {
  const boards = new Set(elements.map((el) => el.artboardId))
  if (boards.size !== 1) fail(`${what} needs elements on one artboard; these span ${[...boards].join(', ')}`)
  return requireArtboard(state, [...boards][0])
}

/** An id an agent supplies must not collide with any element, group or artboard id. */
export function assertFreeId(state: AgentState, id: string, taken: Set<string> = new Set()) {
  if (
    taken.has(id) ||
    state.elements.some((el) => el.id === id || el.groupId === id) ||
    state.artboards.some((ab) => ab.id === id)
  ) {
    fail(`Id "${id}" is already in use; pick another or omit it to get a generated one`)
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** [x, y, w, h] with at most two decimals: the compact box shape every result uses. */
export function boxOf(rect: Rect): number[] {
  return [round2(rect.x), round2(rect.y), round2(rect.w), round2(rect.h)]
}

/** Unrotated visual bounds (lines normalized), the frame transform and scale work in. */
export function boundsOf(elements: WireElement[]): Rect {
  return getBounds(elements) ?? { x: 0, y: 0, w: 0, h: 0 }
}

/** Union of the elements' rotated bounds: what they cover on screen. */
export function rotatedBounds(elements: WireElement[]): Rect {
  const rects = elements.map((el) => rotatedAabb(el))
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  const right = Math.max(...rects.map((r) => r.x + r.w))
  const bottom = Math.max(...rects.map((r) => r.y + r.h))
  return { x, y, w: right - x, h: bottom - y }
}

export function label(el: WireElement): string {
  return el.name ? `"${el.name}" (${el.id})` : el.id
}

/** Ids and boxes of the given elements, the minimum to keep working without a re-read. */
export function elementBoxes(elements: WireElement[]) {
  return elements.map((el) => ({ id: el.id, box: boxOf(el) }))
}

export function textOf(el: WireElement): string {
  return el.text ?? ''
}

/** How far the element's rotated bounds stick out of its artboard, per side (0 when inside). */
export function overhang(el: WireElement, board: Artboard) {
  const r = rotatedAabb(el)
  return {
    left: Math.max(0, -r.x),
    top: Math.max(0, -r.y),
    right: Math.max(0, r.x + r.w - board.width),
    bottom: Math.max(0, r.y + r.h - board.height),
    outside: r.x >= board.width || r.y >= board.height || r.x + r.w <= 0 || r.y + r.h <= 0,
  }
}

export function overhangText(el: WireElement, board: Artboard): string | null {
  const o = overhang(el, board)
  const sides = (['left', 'top', 'right', 'bottom'] as const)
    .filter((side) => o[side] > 0.5)
    .map((side) => `${side} by ${Math.round(o[side])}px`)
  if (!sides.length) return null
  if (o.outside) return `${label(el)} is entirely outside artboard ${board.id} (${board.width}×${board.height})`
  return `${label(el)} sticks out of artboard ${board.id} (${board.width}×${board.height}): ${sides.join(', ')}`
}

/** Measured layout of a text element at its own width. Load its font first. */
export function measureElementText(el: WireElement) {
  const text = textOf(el) || 'Text'
  const block = measureTextBlock(text, el, Math.max(el.w, 1))
  const words = text.split(/\s+/).filter(Boolean)
  const widest = Math.max(0, ...words.map((w) => measureTextBlock(w, el).width))
  return { ...block, widestWord: widest }
}

export function textFitIssue(el: WireElement): string | null {
  if (el.type !== 'text') return null
  const m = measureElementText(el)
  const problems: string[] = []
  if (m.height > el.h + 1) {
    problems.push(
      `needs h ≥ ${m.height} for ${m.lines.length} line${m.lines.length === 1 ? '' : 's'} but h is ${round2(el.h)}`,
    )
  }
  if (m.widestWord > el.w + 1) problems.push(`a word is ${m.widestWord}px wide but w is ${round2(el.w)} so it breaks mid-word`)
  if (!problems.length) return null
  return `${label(el)} text is clipped: ${problems.join('; ')}. Pass autoSize: "height" (or "both"), widen w, or shorten the text.`
}

const MAX_WARNINGS = 12

function capped(list: string[]): string[] {
  if (list.length <= MAX_WARNINGS) return list
  return [...list.slice(0, MAX_WARNINGS), `…and ${list.length - MAX_WARNINGS} more; run check_layout for all`]
}

/** Off-artboard and clipped-text warnings for elements a command produced or changed. */
export async function layoutWarnings(state: AgentState, touched: WireElement[]): Promise<string[]> {
  const out: string[] = []
  const boards = new Map(state.artboards.map((ab) => [ab.id, ab]))
  for (const el of touched) {
    const board = boards.get(el.artboardId)
    const text = board && overhangText(el, board)
    if (text) out.push(text)
  }
  const texts = touched.filter((el) => el.type === 'text')
  if (texts.length) {
    await ensureFontsForElements(texts)
    for (const el of texts) {
      const issue = textFitIssue(el)
      if (issue) out.push(issue)
    }
  }
  return capped(out)
}

/** Attach warnings to a result only when there are some. */
export function withWarnings<T extends object>(result: T, warnings: string[]): T & { warnings?: string[] } {
  return warnings.length ? { ...result, warnings } : result
}
