import {
  boundsOf,
  boxOf,
  elementDefaults,
  fail,
  label,
  measureElementText,
  num,
  overhang,
  overhangText,
  requireArtboard,
  resolveIds,
  rotatedBounds,
  singleArtboard,
  str,
  textFitIssue,
  type AgentOutcome,
  type AgentState,
  type Params,
} from './agentShared'
import { elementsOnArtboard } from './artboards'
import { COMPOSED_TYPES } from './constants'
import { composedParts } from './elements'
import { renderArtboardPng } from './exportPng'
import { ensureFontLoaded, ensureFontsForElements, isFontAvailable, isKnownFont, sanitizeFontFamily } from './fonts'
import { getBounds, rotatedAabb } from './geometry'
import { measureTextBlock } from './textMeasure'
import type { Artboard, CustomComponentDef, LayoutPart, Rect, WireElement } from './types'
import { serializeWireframe } from './wireframeFormat'

// ---- Records -----------------------------------------------------------------

function imageSummary(data: string): string {
  return `<image data, ${Math.round(data.length / 1024)} KB>`
}

/** Strip large image data so documents stay readable for the agent. */
function summarizeImages<T extends { fillImage?: string | null }>(items: T[]): T[] {
  return items.map((item) => (item.fillImage ? { ...item, fillImage: imageSummary(item.fillImage) } : item))
}

const TEXT_FIELDS = ['text', 'fontSize', 'textAlign', 'verticalAlign'] as const
const TYPOGRAPHY = ['fontFamily', 'fontWeight', 'italic', 'underline', 'lineHeight', 'letterSpacing'] as const

/**
 * The element without fields that hold their per-type default (what add_elements fills in),
 * null bindings, or fields its type does not use. Fits straight back into update_elements.
 */
export function compactRecord(
  el: WireElement,
  { includeImages = false, nested = false }: { includeImages?: boolean; nested?: boolean } = {},
): Record<string, unknown> {
  const d = elementDefaults(el.type)
  const out: Record<string, unknown> = { id: el.id, type: el.type }
  if (el.name) out.name = el.name
  // Nested under its artboard, with group names listed once, the record skips what its context says.
  if (!nested) out.artboardId = el.artboardId
  Object.assign(out, { x: el.x, y: el.y, w: el.w, h: el.h, z: el.z })
  if (el.rotation) out.rotation = el.rotation
  if (el.fill !== d.fill) out.fill = el.fill
  if (el.fillImage) out.fillImage = includeImages ? el.fillImage : imageSummary(el.fillImage)
  if (el.stroke !== d.stroke) out.stroke = el.stroke
  if (el.strokeWidth !== d.strokeWidth) out.strokeWidth = el.strokeWidth
  if ((el.opacity ?? 1) !== d.opacity) out.opacity = el.opacity
  if ((el.cornerRadius ?? 0) !== (d.cornerRadius ?? 0)) out.cornerRadius = el.cornerRadius
  if (el.shadows?.length) out.shadows = el.shadows
  if (el.type === 'text') {
    for (const key of TEXT_FIELDS) {
      if (key === 'text' || el[key] !== d[key]) out[key] = el[key]
    }
    for (const key of TYPOGRAPHY) if (el[key] != null) out[key] = el[key]
  }
  if (el.type === 'path') {
    if (el.pathClosed) out.pathClosed = true
    out.pathVertices = el.pathVertices
  }
  if (el.groupId) {
    out.groupId = el.groupId
    if (!nested) Object.assign(out, { groupName: el.groupName, groupKind: el.groupKind })
  }
  if (el.fillVar) out.fillVar = el.fillVar
  if (el.fontSizeVar) out.fontSizeVar = el.fontSizeVar
  if (el.cornerRadiusVar) out.cornerRadiusVar = el.cornerRadiusVar
  if (el.locked) out.locked = true
  return out
}

function partsSize(parts: LayoutPart[]): number[] {
  const b = getBounds(parts)
  return b ? [Math.round(b.w), Math.round(b.h)] : [0, 0]
}

function componentSummary(c: CustomComponentDef) {
  return { id: c.id, name: c.name, size: partsSize(c.parts), parts: c.parts.length }
}

function truncate(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function outlineElement(el: WireElement) {
  const node: Record<string, unknown> = { id: el.id, type: el.type }
  if (el.name) node.name = el.name
  node.box = boxOf(el)
  if (el.type === 'text') node.text = truncate(el.text ?? '')
  if (el.locked) node.locked = true
  return node
}

/** Back-to-front layer tree of one artboard: groups (by their topmost member) and loose elements. */
function outlineLayers(elements: WireElement[]) {
  const groups = new Map<string, WireElement[]>()
  const rows: { z: number; node: unknown }[] = []
  for (const el of elements) {
    if (el.groupId) {
      const members = groups.get(el.groupId)
      if (members) members.push(el)
      else groups.set(el.groupId, [el])
    } else {
      rows.push({ z: el.z, node: outlineElement(el) })
    }
  }
  for (const [groupId, members] of groups) {
    members.sort((a, b) => a.z - b.z)
    const first = members[0]
    rows.push({
      z: members.at(-1)!.z,
      node: {
        groupId,
        name: first.groupName || 'Group',
        kind: first.groupKind || 'group',
        box: boxOf(boundsOf(members)),
        children: members.map(outlineElement),
      },
    })
  }
  return rows.sort((a, b) => a.z - b.z).map((r) => r.node)
}

const OUTLINE_NOTE =
  'box = [x, y, w, h] in artboard px; layers are back-to-front. get_elements({ ids }) returns full fields ' +
  '(element or group ids); get_document({ detail: "compact" }) returns every element without default fields.'

function boardRecord(ab: Artboard) {
  return { id: ab.id, name: ab.name, x: ab.x, y: ab.y, width: ab.width, height: ab.height, presetId: ab.presetId }
}

export function documentView(state: AgentState, params: Params) {
  // Absent detail means the full document: what MCP servers from before detail existed expect
  // (their save_document writes it to disk). Current servers always send one.
  const detail = str(params, 'detail') ?? 'full'
  if (!['outline', 'compact', 'full'].includes(detail)) fail('"detail" must be "outline", "compact" or "full"')
  const includeImages = params.includeImages === true
  const artboardId = str(params, 'artboardId')
  if (artboardId) requireArtboard(state, artboardId)
  const boards = artboardId ? state.artboards.filter((ab) => ab.id === artboardId) : state.artboards
  const elements = artboardId ? elementsOnArtboard(state.elements, artboardId) : state.elements

  if (detail === 'full') {
    const doc = serializeWireframe(state)
    const els = artboardId ? doc.elements.filter((el) => el.artboardId === artboardId) : doc.elements
    return {
      ...doc,
      elements: includeImages ? els : summarizeImages(els),
      components: includeImages
        ? doc.components
        : doc.components?.map((c) => ({ ...c, parts: summarizeImages(c.parts) })),
      selectedIds: state.selectedIds,
    }
  }

  const shared = {
    detail,
    activeArtboardId: state.activeArtboardId,
    selectedIds: state.selectedIds,
    variables: state.variables,
    components: state.components.map(componentSummary),
  }
  if (detail === 'compact') {
    const groups: Record<string, { name: string; kind: string }> = {}
    for (const el of elements) {
      if (el.groupId && !groups[el.groupId]) groups[el.groupId] = { name: el.groupName || 'Group', kind: el.groupKind || 'group' }
    }
    return {
      ...shared,
      groups,
      artboards: boards.map((ab) => ({
        ...boardRecord(ab),
        elements: elementsOnArtboard(elements, ab.id)
          .sort((a, b) => a.z - b.z)
          .map((el) => compactRecord(el, { includeImages, nested: true })),
      })),
      note: 'Elements are back-to-front per artboard; fields at their per-type default are left out. groups maps groupId to its name and kind.',
    }
  }
  return {
    ...shared,
    artboards: boards.map((ab) => ({
      ...boardRecord(ab),
      layers: outlineLayers(elementsOnArtboard(elements, ab.id)),
    })),
    note: OUTLINE_NOTE,
  }
}

// ---- Search ------------------------------------------------------------------

function readRect(value: unknown, key: string): Rect | undefined {
  if (value == null) return undefined
  const r = value as Params
  const ok = ['x', 'y', 'w', 'h'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]))
  if (!ok) fail(`"${key}" must be { x, y, w, h } in artboard px`)
  return { x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number }
}

const contains = (hay: string | undefined, needle: string) => Boolean(hay?.toLowerCase().includes(needle))

/** Compact records by ids, or found by case-insensitive filters (all must match). */
export function getElements(state: AgentState, params: Params) {
  const ids = Array.isArray(params.ids) && params.ids.length ? params.ids.map(String) : null
  let found = ids ? resolveIds(state, ids) : state.elements
  const artboardId = str(params, 'artboardId')
  const within = readRect(params.within, 'within')
  if (artboardId || within) {
    const board = requireArtboard(state, artboardId)
    found = found.filter((el) => el.artboardId === board.id)
  }
  const textQ = str(params, 'text')?.toLowerCase()
  const nameQ = str(params, 'name')?.toLowerCase()
  const type = str(params, 'type')
  const kind = str(params, 'groupKind')?.toLowerCase()
  if (textQ) found = found.filter((el) => el.type === 'text' && contains(el.text, textQ))
  if (nameQ) found = found.filter((el) => contains(el.name, nameQ) || contains(el.groupName, nameQ))
  if (type) found = found.filter((el) => el.type === type)
  if (kind) found = found.filter((el) => el.groupKind?.toLowerCase() === kind)
  if (within) {
    found = found.filter((el) => {
      const r = rotatedAabb(el)
      return r.x >= within.x && r.y >= within.y && r.x + r.w <= within.x + within.w && r.y + r.h <= within.y + within.h
    })
  }
  const order = new Map(state.artboards.map((ab, i) => [ab.id, i]))
  found = [...found].sort((a, b) => (order.get(a.artboardId) ?? 0) - (order.get(b.artboardId) ?? 0) || a.z - b.z)
  const limit = Math.max(1, Math.floor(num(params, 'limit') ?? 50))
  const result: Record<string, unknown> = {
    elements: found.slice(0, limit).map((el) => compactRecord(el, { includeImages: params.includeImages === true })),
    total: found.length,
  }
  if (found.length > limit) result.note = `Showing ${limit} of ${found.length}; raise limit or narrow the filters.`
  return result
}

export function selectionView(state: AgentState) {
  const selected = state.elements.filter((el) => state.selectedIds.includes(el.id))
  return {
    activeArtboardId: state.activeArtboardId,
    selectedIds: state.selectedIds,
    elements: selected.map((el) => compactRecord(el)),
  }
}

// ---- Layout check ------------------------------------------------------------

type Issue = { code: string; severity: 'error' | 'warning' | 'info'; ids: string[]; message: string }

/** Where the glyphs of a text element actually sit inside its box (font loaded). */
function inkRect(el: WireElement): Rect | null {
  if (!(el.text ?? '').trim()) return null
  const m = measureElementText(el)
  const w = Math.min(m.width, el.w)
  const h = Math.min(m.height, el.h)
  let x = el.x
  let y = el.y
  if (el.textAlign === 'middle') x += (el.w - w) / 2
  if (el.textAlign === 'right') x += el.w - w
  if (el.verticalAlign === 'middle') y += Math.max(0, (el.h - h) / 2)
  if (el.verticalAlign === 'bottom') y += Math.max(0, el.h - h)
  return { x, y, w, h }
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function blend(fg: string, bg: string, alpha: number): string {
  const channel = (hex: string, shift: number) => (parseInt(hex.slice(1), 16) >> shift) & 255
  const mix = (shift: number) => Math.round(channel(fg, shift) * alpha + channel(bg, shift) * (1 - alpha))
  return `#${[16, 8, 0].map((s) => mix(s).toString(16).padStart(2, '0')).join('')}`
}

const solidHex = (paint: string | undefined) => (paint && /^#[0-9a-f]{6}$/i.test(paint) ? paint.toLowerCase() : null)

/**
 * Contrast of a text element against the topmost opaque solid shape under its center (the
 * artboard's white when none). Null when the backdrop is unknown (gradient, image, translucent).
 */
function textContrast(el: WireElement, all: WireElement[]): { ratio: number; backdrop: WireElement | null } | null {
  const ink = solidHex(el.fill)
  if (!ink) return null
  const cx = el.x + el.w / 2
  const cy = el.y + el.h / 2
  const below = all
    .filter((o) => o.z < el.z && ['rect', 'circle', 'image', 'triangle'].includes(o.type))
    .filter((o) => cx >= o.x && cx <= o.x + o.w && cy >= o.y && cy <= o.y + o.h && !o.rotation)
    .sort((a, b) => b.z - a.z)
  let backdrop: WireElement | null = null
  let bg = '#ffffff'
  for (const o of below) {
    if (o.fillImage) return null
    if (!o.fill || o.fill === 'transparent' || o.type === 'image') continue
    const solid = solidHex(o.fill)
    if (!solid || (o.opacity ?? 1) < 0.95) return null
    backdrop = o
    bg = solid
    break
  }
  const fg = blend(ink, bg, el.opacity ?? 1)
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a)
  return { ratio: (hi + 0.05) / (lo + 0.05), backdrop }
}

function intersection(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const w = Math.min(a.x + a.w, b.x + b.w) - x
  const h = Math.min(a.y + a.h, b.y + b.h) - y
  return w > 1 && h > 1 ? { x, y, w, h } : null
}

export async function checkLayout(state: AgentState, params: Params) {
  const ids = Array.isArray(params.ids) && params.ids.length ? params.ids.map(String) : null
  const artboardId = str(params, 'artboardId')
  const boards = artboardId
    ? [requireArtboard(state, artboardId)]
    : ids
      ? state.artboards
      : [requireArtboard(state, undefined)]
  const focus = ids ? new Set(resolveIds(state, ids).map((el) => el.id)) : null
  const issues: Issue[] = []
  const add = (issue: Issue) => issues.push(issue)

  for (const board of boards) {
    const all = elementsOnArtboard(state.elements, board.id)
    const scoped = focus ? all.filter((el) => focus.has(el.id)) : all
    if (!scoped.length) continue
    await ensureFontsForElements(scoped)

    for (const el of scoped) {
      const off = overhangText(el, board)
      if (off) {
        add({
          code: 'off_artboard',
          severity: overhang(el, board).outside ? 'error' : 'warning',
          ids: [el.id],
          message: `${off}. Move it inside (transform_elements / update_elements) or shrink it.`,
        })
      }
      const size = el.type === 'line' ? Math.hypot(el.w, el.h) : Math.min(el.w, el.h)
      if (!(size > 0)) {
        add({ code: 'zero_size', severity: 'error', ids: [el.id], message: `${label(el)} has no size (${el.w}×${el.h}); give it a size or delete it.` })
      } else if (size < 2 && !(el.type === 'line' || el.type === 'rect')) {
        add({ code: 'tiny_size', severity: 'warning', ids: [el.id], message: `${label(el)} is only ${el.w}×${el.h}px, too small to see; resize or delete it.` })
      }
      if (el.type !== 'text') continue
      if (!(el.text ?? '').trim()) {
        add({ code: 'empty_text', severity: 'warning', ids: [el.id], message: `${label(el)} has no text (the editor shows a "Text" placeholder); set text or delete it.` })
        continue
      }
      const fit = textFitIssue(el)
      if (fit) add({ code: 'text_overflow', severity: 'error', ids: [el.id], message: fit })
      const contrast = textContrast(el, all)
      if (contrast && contrast.ratio < 3) {
        const on = contrast.backdrop ? `${label(contrast.backdrop)} (${contrast.backdrop.fill})` : 'the white artboard'
        add({
          code: 'low_contrast',
          severity: contrast.ratio < 1.5 ? 'error' : 'warning',
          ids: contrast.backdrop ? [el.id, contrast.backdrop.id] : [el.id],
          message:
            `Text ${label(el)} (${el.fill}${(el.opacity ?? 1) < 1 ? ` at opacity ${el.opacity}` : ''}) on ${on} has ` +
            `contrast ${contrast.ratio.toFixed(2)}:1, hard to read (aim for 4.5:1); change the text or background color.`,
        })
      }
    }

    const families = new Set(scoped.filter((el) => el.type === 'text' && el.fontFamily).map((el) => el.fontFamily!))
    for (const family of families) {
      const users = scoped.filter((el) => el.type === 'text' && el.fontFamily === family).map((el) => el.id)
      if (!isFontAvailable(family)) {
        add({ code: 'font_not_loaded', severity: 'warning', ids: users, message: `Font "${family}" did not load, so its text renders in a fallback face; use a family from the guide's font list.` })
      } else if (!isKnownFont(family)) {
        add({ code: 'font_not_in_catalog', severity: 'info', ids: users, message: `Font "${family}" is not in the catalog but loaded from Google Fonts.` })
      }
    }

    // Overlapping glyphs, not boxes: labels routinely sit in generous boxes that touch.
    const inks = scoped
      .filter((el) => el.type === 'text' && !el.rotation)
      .map((el) => ({ el, ink: inkRect(el) }))
      .filter((t): t is { el: WireElement; ink: Rect } => Boolean(t.ink))
    const others = focus
      ? all
          .filter((el) => el.type === 'text' && !el.rotation && !focus.has(el.id))
          .map((el) => ({ el, ink: inkRect(el) }))
          .filter((t): t is { el: WireElement; ink: Rect } => Boolean(t.ink))
      : []
    const pool = [...inks, ...others]
    // An opaque shape stacked between the two (a dialog over a table) hides the lower text.
    const covered = (a: WireElement, b: WireElement, hit: Rect) =>
      all.some(
        (o) =>
          o.type !== 'text' &&
          o.type !== 'line' &&
          o.z > Math.min(a.z, b.z) &&
          o.z < Math.max(a.z, b.z) &&
          !o.rotation &&
          (o.fillImage || (o.fill && o.fill !== 'transparent')) &&
          (o.opacity ?? 1) >= 0.95 &&
          hit.x >= o.x && hit.y >= o.y && hit.x + hit.w <= o.x + o.w && hit.y + hit.h <= o.y + o.h,
      )
    for (let i = 0; i < inks.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        const hit = intersection(inks[i].ink, pool[j].ink)
        if (!hit) continue
        const a = inks[i].el
        const b = pool[j].el
        if (covered(a, b, hit)) continue
        add({
          code: 'text_overlap',
          severity: 'warning',
          ids: [a.id, b.id],
          message:
            `Text ${label(a)} and ${label(b)} overlap by ${Math.round(hit.w)}×${Math.round(hit.h)}px at ` +
            `(${Math.round(hit.x)}, ${Math.round(hit.y)}); move one, or narrow / wrap them.`,
        })
      }
    }

    const byZ = new Map<number, string[]>()
    for (const el of all) byZ.set(el.z, [...(byZ.get(el.z) ?? []), el.id])
    for (const [z, sameZ] of byZ) {
      if (sameZ.length < 2 || (focus && !sameZ.some((id) => focus.has(id)))) continue
      add({ code: 'duplicate_z', severity: 'warning', ids: sameZ, message: `${sameZ.length} elements on ${board.id} share z ${z}, so their stacking is arbitrary; use reorder_elements.` })
    }
  }

  const count = (s: Issue['severity']) => issues.filter((i) => i.severity === s).length
  const summary = issues.length
    ? `${count('error')} errors, ${count('warning')} warnings, ${count('info')} info`
    : 'No issues found'
  return { artboards: boards.map((b) => b.id), summary, issues }
}

// ---- Text, widgets -----------------------------------------------------------

export async function measureText(params: Params) {
  const text = params.text
  if (typeof text !== 'string') fail('"text" must be a string')
  const fontSize = num(params, 'fontSize')
  if (!fontSize || fontSize <= 0) fail('"fontSize" must be a positive number')
  const fontFamily = params.fontFamily == null ? undefined : sanitizeFontFamily(params.fontFamily)
  if (params.fontFamily != null && !fontFamily) fail('"fontFamily" must be a font family name')
  const style = {
    fontSize,
    fontFamily,
    fontWeight: num(params, 'fontWeight'),
    italic: params.italic === true,
    lineHeight: num(params, 'lineHeight'),
    letterSpacing: num(params, 'letterSpacing'),
  }
  await ensureFontLoaded(fontFamily, style.fontWeight ?? 400, style.italic)
  const maxWidth = num(params, 'maxWidth')
  const m = measureTextBlock(text || 'Text', style, maxWidth)
  const result: Record<string, unknown> = {
    width: m.width,
    height: m.height,
    lineCount: m.lines.length,
    box: [m.width + 2, m.height],
  }
  if (m.lines.length <= 20) result.lines = m.lines
  if (!isFontAvailable(fontFamily)) result.warning = `Font "${fontFamily}" did not load; measured with the fallback face.`
  return result
}

function widgetInfo(kind: string, parts: LayoutPart[], detail: boolean) {
  const info: Record<string, unknown> = { kind, size: partsSize(parts) }
  if (detail) {
    const b = getBounds(parts) ?? { x: 0, y: 0, w: 0, h: 0 }
    info.parts = parts.map((p) => ({
      name: p.name,
      type: p.type,
      box: boxOf({ x: p.x - b.x, y: p.y - b.y, w: p.w, h: p.h }),
      ...(p.type === 'text' ? { text: p.text } : {}),
    }))
    return info
  }
  const texts = parts.filter((p) => p.type === 'text')
  if (texts.length) info.text = Object.fromEntries(texts.map((p) => [p.name ?? '', p.text ?? '']))
  info.parts = parts.filter((p) => p.type !== 'text').map((p) => p.name ?? p.type)
  return info
}

export function listWidgets(state: AgentState, params: Params) {
  const kind = str(params, 'kind')
  if (kind) {
    const builtIn = COMPOSED_TYPES.find((c) => c.type === kind)
    if (builtIn) return widgetInfo(kind, composedParts(builtIn.type), true)
    const def = state.components.find((c) => c.id === kind || c.name === kind)
    if (!def) fail(`Unknown widget "${kind}". Built-in kinds: ${COMPOSED_TYPES.map((c) => c.type).join(', ')}`)
    return { ...widgetInfo(def.name, def.parts, true), id: def.id }
  }
  return {
    builtIn: COMPOSED_TYPES.map((c) => widgetInfo(c.type, composedParts(c.type), false)),
    components: state.components.map((c) => ({ id: c.id, ...widgetInfo(c.name, c.parts, false) })),
    note: 'text maps each text part name to its default text (insert_widget text overrides use these names). list_widgets({ kind }) adds part types and boxes.',
  }
}

// ---- Screenshot --------------------------------------------------------------

/** Canvas size browsers reliably allocate. */
const MAX_EXPORT_SIDE = 16384
/** Crops are enlarged until their long side reaches this, so details stay legible. */
const CROP_TARGET_SIDE = 800
const MAX_CROP_SCALE = 3

function clampToBoard(rect: Rect, board: Artboard): Rect {
  const x = Math.max(0, Math.floor(rect.x))
  const y = Math.max(0, Math.floor(rect.y))
  const right = Math.min(board.width, Math.ceil(rect.x + rect.w))
  const bottom = Math.min(board.height, Math.ceil(rect.y + rect.h))
  if (right - x < 1 || bottom - y < 1) fail(`The requested area lies outside artboard ${board.id} (${board.width}×${board.height})`)
  return { x, y, w: right - x, h: bottom - y }
}

export async function screenshot(state: AgentState, params: Params): Promise<AgentOutcome> {
  const ids = Array.isArray(params.ids) && params.ids.length ? params.ids.map(String) : null
  const targets = ids ? resolveIds(state, ids) : []
  const board = targets.length
    ? singleArtboard(state, targets, 'screenshot with ids')
    : requireArtboard(state, str(params, 'artboardId'))
  const padding = num(params, 'padding') ?? 16
  const region = readRect(params.region, 'region')
  let area: Rect = { x: 0, y: 0, w: board.width, h: board.height }
  if (targets.length) {
    const b = rotatedBounds(targets)
    area = { x: b.x - padding, y: b.y - padding, w: b.w + padding * 2, h: b.h + padding * 2 }
  } else if (region) {
    area = region
  }
  const crop = Boolean(targets.length || region)
  area = clampToBoard(area, board)
  const longest = Math.max(area.w, area.h)
  // Uncapped unless asked: older servers' export_png expects the artboard at full size.
  const maxSide = num(params, 'maxSide') ?? MAX_EXPORT_SIDE
  const requested = num(params, 'scale')
  if (requested != null && !(requested > 0)) fail('"scale" must be > 0')
  const wanted = requested ?? (crop ? Math.min(MAX_CROP_SCALE, Math.max(1, CROP_TARGET_SIDE / longest)) : 1)
  const capped = wanted * longest > maxSide
  const scale = Math.floor(Math.min(wanted, maxSide / longest) * 1000) / 1000
  if (params.isolate === true && !targets.length) fail('isolate needs ids')
  const painted = params.isolate === true ? targets : elementsOnArtboard(state.elements, board.id)
  const dataUrl = await renderArtboardPng(board, painted, { region: area, scale })
  const result: Record<string, unknown> = {
    artboardId: board.id,
    region: boxOf(area),
    scale,
    width: Math.max(1, Math.round(area.w * scale)),
    height: Math.max(1, Math.round(area.h * scale)),
    image: dataUrl.replace(/^data:image\/png;base64,/, ''),
    mimeType: 'image/png',
  }
  if (capped) {
    result.note = `Scaled down to ${scale} to keep the long side ≤ ${maxSide}px; crop with ids or region for detail.`
  }
  return { result }
}
