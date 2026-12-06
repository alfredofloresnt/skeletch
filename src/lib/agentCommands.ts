import { checkLayout, documentView, getElements, listWidgets, measureText, screenshot, selectionView } from './agentRead'
import {
  AgentCommandError,
  assertFreeId,
  boundsOf,
  boxOf,
  elementBoxes,
  elementDefaults,
  fail,
  idList,
  label,
  layoutWarnings,
  num,
  requireArtboard,
  resolveIds,
  rotatedBounds,
  singleArtboard,
  str,
  withWarnings,
  type AgentOutcome,
  type AgentState,
  type Params,
} from './agentShared'
import {
  checkElementInput,
  checkFinalElement,
  checkHexColor,
  fitTextBox,
  loadFontsWithWarnings,
  type AutoSize,
} from './agentValidate'
import { buildAgentGuide } from './agentPrompt'
import { alignUnits, distributeUnits, unitOf, type AlignMode, type DistributeAxis } from './arrange'
import { createArtboard, elementsOnArtboard, nextArtboardPosition } from './artboards'
import { COMPOSED_TYPES, FRAME_PRESETS } from './constants'
import { addComponent, removeComponent, selectionToParts } from './customComponents'
import {
  bringForward,
  bringToFront,
  composedParts,
  groupElements,
  isComposedKind,
  mapArtboardElements,
  nextZ,
  renameGroup,
  sendBackward,
  sendToBack,
  ungroup,
} from './elements'
import { ensureFontsForElements } from './fonts'
import { getBounds, snap, uid } from './geometry'
import { measureTextBlock } from './textMeasure'
import type { Artboard, AtomicType, DesignVariable, LayoutPart, Rect, WireElement } from './types'
import {
  clearVariableBindings,
  createVariable,
  sanitizeName,
  syncElementsToVariable,
  updateVariableValue,
} from './variables'
import { parseWireframe, sanitizeArtboard, sanitizeElement } from './wireframeFormat'

export { AgentCommandError, type AgentOutcome, type AgentState } from './agentShared'

/** Keep the literal fill / fontSize / cornerRadius in step with any bound variables. */
function syncBindings(el: WireElement, variables: DesignVariable[]): WireElement {
  let next = el
  for (const v of variables) {
    if (el.fillVar === v.id || el.fontSizeVar === v.id || el.cornerRadiusVar === v.id) {
      next = syncElementsToVariable([next], v)[0]
    }
  }
  return next
}

function finishElement(el: WireElement, variables: DesignVariable[]): WireElement {
  return syncBindings(sanitizeElement(el), variables)
}

function checkKeys(where: string, value: Params, allowed: string[]) {
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k))
  if (unknown.length) fail(`${where}: unknown field ${unknown.map((k) => `"${k}"`).join(', ')}; allowed: ${allowed.join(', ')}`)
}

function suppliedId(state: AgentState, value: unknown, where: string, taken?: Set<string>): string | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string' || !value.trim()) fail(`${where} must be a non-empty string`)
  assertFreeId(state, value, taken)
  return value
}

/** Fill in text box sizes the agent left out (or asked to refit); fonts must be loaded. */
function sizeText(el: WireElement, given: { w: boolean; h: boolean }, autoSize?: AutoSize, anchor = false): WireElement {
  if (el.type !== 'text') return el
  if (autoSize) return fitTextBox(el, autoSize, { anchor })
  if (!given.w && !given.h) return fitTextBox(el, 'both')
  if (!given.w) return { ...fitTextBox(el, 'both'), h: el.h }
  if (!given.h) return fitTextBox(el, 'height')
  return el
}

// ---- Elements ----------------------------------------------------------------

async function addElements(state: AgentState, params: Params): Promise<AgentOutcome> {
  const board = requireArtboard(state, str(params, 'artboardId'))
  const raw = params.elements
  if (!Array.isArray(raw) || !raw.length) fail('"elements" must be a non-empty array')

  const taken = new Set<string>()
  let z = nextZ(elementsOnArtboard(state.elements, board.id))
  let group: { id: string; name: string; kind: string } | null = null
  if (params.group != null) {
    if (typeof params.group !== 'object') fail('"group" must be { id?, name?, kind? }')
    const g = params.group as Params
    checkKeys('group', g, ['id', 'name', 'kind'])
    const id = suppliedId(state, g.id, 'group.id') ?? uid('grp')
    taken.add(id)
    group = { id, name: str(g, 'name') || 'Group', kind: str(g, 'kind') || 'group' }
  }

  const warnings: string[] = []
  const drafts = raw.map((item, i) => {
    const where = `elements[${i}]`
    const checked = checkElementInput(state, item, where, ['id', 'z'])
    warnings.push(...checked.warnings)
    const input = item as Params
    const type = checked.patch.type as AtomicType | undefined
    if (!type) fail(`${where}.type is required: rect, circle, triangle, line, text, image or path`)
    const id = suppliedId(state, input.id, `${where}.id`, taken) ?? uid()
    taken.add(id)
    const d = elementDefaults(type)
    const el: WireElement = {
      id,
      type,
      artboardId: board.id,
      x: 0,
      y: 0,
      w: d.w,
      h: d.h,
      z: input.z == null ? z++ : (num(input, 'z') as number),
      fill: d.fill,
      stroke: d.stroke,
      strokeWidth: d.strokeWidth,
      opacity: d.opacity,
      cornerRadius: d.cornerRadius ?? 0,
      text: d.text,
      fontSize: d.fontSize,
      textAlign: d.textAlign || 'left',
      verticalAlign: d.verticalAlign || 'top',
      groupId: null,
      ...checked.patch,
    }
    if (group) Object.assign(el, { groupId: group.id, groupName: group.name, groupKind: group.kind })
    if (checked.autoSize && type !== 'text') checkFinalElement(el, where, checked.autoSize)
    return {
      el: finishElement(el, state.variables),
      where,
      autoSize: checked.autoSize,
      given: { w: 'w' in checked.patch, h: 'h' in checked.patch },
    }
  })

  warnings.push(...(await loadFontsWithWarnings(drafts.map((d) => d.el))))
  const created = drafts.map(({ el, where, autoSize, given }) => {
    const sized = sizeText(el, given, autoSize)
    checkFinalElement(sized, where, autoSize)
    return sized
  })

  const next: AgentState = {
    ...state,
    activeArtboardId: board.id,
    elements: [...state.elements, ...created],
    selectedIds: created.map((el) => el.id),
  }
  warnings.push(...(await layoutWarnings(next, created)))
  return {
    result: withWarnings(
      { artboardId: board.id, groupId: group?.id ?? null, elements: elementBoxes(created) },
      warnings,
    ),
    next,
    mutates: true,
  }
}

/** Fields that would scatter a group's members if applied to each of them alike. */
const PER_ELEMENT_FIELDS = ['type', 'x', 'y', 'w', 'h', 'rotation', 'pathVertices', 'artboardId', 'z']
const TEXT_ONLY_FIELDS = [
  'text',
  'fontSize',
  'fontSizeVar',
  'textAlign',
  'verticalAlign',
  'fontFamily',
  'fontWeight',
  'italic',
  'underline',
  'lineHeight',
  'letterSpacing',
  'autoSize',
]
const PAINT_FIELDS = ['fill', 'fillVar', 'stroke', 'strokeWidth', 'opacity']

async function updateElements(state: AgentState, params: Params): Promise<AgentOutcome> {
  const updates = params.updates
  if (!Array.isArray(updates) || !updates.length) fail('"updates" must be a non-empty array')
  const patches = new Map<string, { patch: Partial<WireElement>; autoSize?: AutoSize; where: string }>()
  const warnings: string[] = []
  for (const [i, item] of updates.entries()) {
    const where = `updates[${i}]`
    const checked = checkElementInput(state, item, where, ['id', 'artboardId', 'z'])
    warnings.push(...checked.warnings)
    const input = item as Params
    const id = str(input, 'id', true)
    const patch = checked.patch
    if (input.artboardId != null) patch.artboardId = requireArtboard(state, String(input.artboardId)).id
    if (input.z != null) patch.z = num(input, 'z')
    // A literal value replaces a variable binding unless the binding is set too.
    if ('fill' in patch && !('fillVar' in patch)) patch.fillVar = null
    if ('fontSize' in patch && !('fontSizeVar' in patch)) patch.fontSizeVar = null
    if ('cornerRadius' in patch && !('cornerRadiusVar' in patch)) patch.cornerRadiusVar = null

    const targets = resolveIds(state, [id])
    const onGroup = !state.elements.some((el) => el.id === id)
    if (onGroup) {
      const keys = Object.keys(input)
      const scattered = keys.filter((k) => PER_ELEMENT_FIELDS.includes(k))
      if (scattered.length) {
        fail(
          `${where}: "${id}" is a group; ${scattered.join(', ')} would apply to every member alike. ` +
            'Use transform_elements to move or resize a group, or update its members by element id.',
        )
      }
      const textKeys = keys.filter((k) => TEXT_ONLY_FIELDS.includes(k))
      if (textKeys.length && !targets.some((el) => el.type === 'text')) {
        fail(`${where}: group "${id}" has no text members for ${textKeys.join(', ')}`)
      }
      const painted = keys.filter((k) => PAINT_FIELDS.includes(k))
      if (painted.length && new Set(targets.map((el) => el.type === 'text')).size > 1) {
        warnings.push(
          `${where}: ${painted.join(', ')} went to every member of group "${id}", text and shapes alike ` +
            '(for text that is the text color). Target element ids to color only some of them.',
        )
      }
    }
    // On a group, text fields only reach its text members.
    const shapePatch = Object.fromEntries(Object.entries(patch).filter(([k]) => !TEXT_ONLY_FIELDS.includes(k)))
    for (const el of targets) {
      const textOnly = onGroup && el.type !== 'text'
      const prev = patches.get(el.id)
      patches.set(el.id, {
        patch: { ...prev?.patch, ...(textOnly ? shapePatch : patch) },
        autoSize: (textOnly ? undefined : checked.autoSize) ?? prev?.autoSize,
        where,
      })
    }
  }

  const changed: WireElement[] = []
  const elements = state.elements.map((el) => {
    const entry = patches.get(el.id)
    if (!entry) return el
    const next = finishElement({ ...el, ...entry.patch }, state.variables)
    if (entry.autoSize && next.type !== 'text') checkFinalElement(next, entry.where, entry.autoSize)
    changed.push(next)
    return next
  })
  warnings.push(...(await loadFontsWithWarnings(changed)))
  const sized = new Map(
    changed.map((el) => {
      const entry = patches.get(el.id)!
      const next = entry.autoSize ? fitTextBox(el, entry.autoSize, { anchor: true }) : el
      checkFinalElement(next, entry.where, entry.autoSize)
      return [el.id, next]
    }),
  )
  const nextState = { ...state, elements: elements.map((el) => sized.get(el.id) ?? el) }
  const touched = [...sized.values()]
  warnings.push(...(await layoutWarnings(nextState, touched)))
  return {
    result: withWarnings({ elements: elementBoxes(touched) }, warnings),
    next: nextState,
    mutates: true,
  }
}

function deleteElements(state: AgentState, params: Params): AgentOutcome {
  const gone = new Set(resolveIds(state, idList(params)).map((el) => el.id))
  return {
    result: { deleted: [...gone] },
    next: {
      ...state,
      elements: state.elements.filter((el) => !gone.has(el.id)),
      selectedIds: state.selectedIds.filter((id) => !gone.has(id)),
    },
    mutates: true,
  }
}

/** Map `els` from the `from` frame into `to`; edges round to whole px so touching parts keep touching. */
function scaleInto(els: WireElement[], from: Rect, to: Rect, scaleText: boolean): WireElement[] {
  const sx = from.w >= 1 ? to.w / from.w : 1
  const sy = from.h >= 1 ? to.h / from.h : 1
  return els.map((el) => {
    const x = Math.round(to.x + (el.x - from.x) * sx)
    const y = Math.round(to.y + (el.y - from.y) * sy)
    const w = Math.round(to.x + (el.x + el.w - from.x) * sx) - x
    const h = Math.round(to.y + (el.y + el.h - from.y) * sy) - y
    const next = { ...el, x, y, w: el.type === 'line' ? w : Math.max(1, w), h: el.type === 'line' ? h : Math.max(1, h) }
    if (scaleText && el.fontSize) next.fontSize = Math.max(1, Math.round(el.fontSize * sy * 100) / 100)
    return next
  })
}

/**
 * Font sizes stay when a group scales, so a text box must not shrink below what its text
 * needs (up to its old size); it keeps its textAlign / verticalAlign edge.
 */
async function keepTextFitting(scaled: WireElement[], before: WireElement[]): Promise<WireElement[]> {
  const old = new Map(before.map((el) => [el.id, el]))
  const shrunk = scaled.filter((el) => {
    const prev = old.get(el.id)
    return el.type === 'text' && prev && (el.w < prev.w || el.h < prev.h)
  })
  if (!shrunk.length) return scaled
  await ensureFontsForElements(shrunk)
  return scaled.map((el) => {
    const prev = old.get(el.id)
    if (!prev || !shrunk.includes(el)) return el
    const content = el.text || 'Text'
    const w = el.w < prev.w ? Math.max(el.w, Math.min(prev.w, measureTextBlock(content, el).width + 2)) : el.w
    const needed = measureTextBlock(content, el, w).height
    const h = el.h < prev.h ? Math.max(el.h, Math.min(prev.h, needed)) : el.h
    const shiftX = el.textAlign === 'middle' ? (w - el.w) / 2 : el.textAlign === 'right' ? w - el.w : 0
    const shiftY = el.verticalAlign === 'middle' ? (h - el.h) / 2 : el.verticalAlign === 'bottom' ? h - el.h : 0
    return { ...el, x: Math.round(el.x - shiftX), y: Math.round(el.y - shiftY), w, h }
  })
}

/** Move elements to `board`, stacking them above what is there in their current order. */
function restack(els: WireElement[], board: string, others: WireElement[]): WireElement[] {
  let z = nextZ(elementsOnArtboard(others, board))
  const order = [...els].sort((a, b) => a.z - b.z).map((el) => el.id)
  const zOf = new Map(order.map((id) => [id, z++]))
  return els.map((el) => ({ ...el, artboardId: board, z: zOf.get(el.id)! }))
}

async function transformElements(state: AgentState, params: Params): Promise<AgentOutcome> {
  const els = resolveIds(state, idList(params))
  const locked = els.filter((el) => el.locked)
  if (locked.length) {
    fail(`Locked elements cannot be transformed: ${locked.map(label).join(', ')}. Unlock them with update_elements { locked: false } first.`)
  }
  const source = singleArtboard(state, els, 'transform_elements')
  const target = params.artboardId == null ? source : requireArtboard(state, str(params, 'artboardId'))
  const [dx, dy, x, y, w, h] = ['dx', 'dy', 'x', 'y', 'w', 'h'].map((k) => num(params, k))
  if (dx != null && x != null) fail('Pass dx or x, not both')
  if (dy != null && y != null) fail('Pass dy or y, not both')
  if ((w != null && !(w > 0)) || (h != null && !(h > 0))) fail('w and h must be > 0')
  if ([dx, dy, x, y, w, h].every((v) => v == null) && target.id === source.id) {
    fail('Nothing to do: pass dx/dy, x/y, w/h or another artboardId')
  }
  const from = boundsOf(els)
  if (w != null && from.w < 1) fail('These elements have no width to scale (e.g. a vertical line)')
  if (h != null && from.h < 1) fail('These elements have no height to scale (e.g. a horizontal line)')
  const to = { x: x ?? from.x + (dx ?? 0), y: y ?? from.y + (dy ?? 0), w: w ?? from.w, h: h ?? from.h }
  let moved: WireElement[]
  if (w == null && h == null) {
    // Pure moves keep fractional sizes exactly.
    moved = els.map((el) => ({ ...el, x: el.x + to.x - from.x, y: el.y + to.y - from.y }))
  } else {
    const scaleText = params.scaleText === true
    moved = scaleInto(els, from, to, scaleText)
    if (!scaleText) moved = await keepTextFitting(moved, els)
  }
  if (target.id !== source.id) {
    moved = restack(moved, target.id, state.elements.filter((el) => !els.includes(el)))
  }
  const byId = new Map(moved.map((el) => [el.id, el]))
  const next = {
    ...state,
    activeArtboardId: target.id,
    elements: state.elements.map((el) => byId.get(el.id) ?? el),
  }
  const warnings = await layoutWarnings(next, moved)
  return {
    result: withWarnings({ artboardId: target.id, ids: moved.map((el) => el.id), box: boxOf(boundsOf(moved)) }, warnings),
    next,
    mutates: true,
  }
}

/** Put `created` just above the topmost of `sources` on each artboard, lifting what was above. */
function insertAbove(
  elements: WireElement[],
  created: WireElement[],
  sources: WireElement[],
): { elements: WireElement[]; inserted: WireElement[] } {
  let next = elements
  const inserted: WireElement[] = []
  for (const board of new Set(created.map((el) => el.artboardId))) {
    const mine = created.filter((el) => el.artboardId === board).sort((a, b) => a.z - b.z)
    const top = Math.max(...sources.filter((el) => el.artboardId === board).map((el) => el.z))
    next = next.map((el) => (el.artboardId === board && el.z > top ? { ...el, z: el.z + mine.length } : el))
    const placed = mine.map((el, i) => ({ ...el, z: top + 1 + i }))
    inserted.push(...placed)
    next = [...next, ...placed]
  }
  return { elements: next, inserted }
}

async function duplicateElements(state: AgentState, params: Params): Promise<AgentOutcome> {
  const els = resolveIds(state, idList(params))
  const count = num(params, 'count') ?? 1
  if (!Number.isInteger(count) || count < 1 || count > 200) fail('"count" must be a whole number from 1 to 200')
  const target = params.artboardId == null ? null : requireArtboard(state, str(params, 'artboardId'))
  const crossBoard = Boolean(target && els.some((el) => el.artboardId !== target.id))
  const dx = num(params, 'dx') ?? (crossBoard ? 0 : 16)
  const dy = num(params, 'dy') ?? (crossBoard ? 0 : 16)
  // A whole group copies into a new group; some members of a group stay in that group.
  const whole = new Set(
    [...new Set(els.map((el) => el.groupId).filter(Boolean))].filter((gid) =>
      state.elements.filter((el) => el.groupId === gid).every((el) => els.includes(el)),
    ),
  )

  let elements = state.elements
  const taken = new Set([
    ...state.elements.flatMap((el) => (el.groupId ? [el.id, el.groupId] : [el.id])),
    ...state.artboards.map((ab) => ab.id),
  ])
  // Predictable ids ("<id>-2", "<id>-3", … the next free number) so a batch can refer to the copies.
  const copyId = (id: string) => {
    let n = 2
    while (taken.has(`${id}-${n}`)) n++
    taken.add(`${id}-${n}`)
    return `${id}-${n}`
  }
  const copies: { ids: string[]; groupIds: string[]; box: number[] }[] = []
  let above = els
  for (let k = 1; k <= count; k++) {
    const groupMap = new Map<string, string>()
    const created = els.map((el) => {
      let groupId = el.groupId ?? null
      if (groupId && (whole.has(groupId) || crossBoard)) {
        if (!groupMap.has(groupId)) groupMap.set(groupId, copyId(groupId))
        groupId = groupMap.get(groupId)!
      }
      return { ...el, id: copyId(el.id), x: el.x + dx * k, y: el.y + dy * k, groupId }
    })
    let stacked: WireElement[]
    if (target && crossBoard) {
      stacked = restack(created, target.id, elements)
      elements = [...elements, ...stacked]
    } else {
      // Like a design tool: each copy sits right above its source, under whatever was above it.
      ;({ elements, inserted: stacked } = insertAbove(elements, created, above))
      above = stacked
    }
    copies.push({ ids: stacked.map((el) => el.id), groupIds: [...groupMap.values()], box: boxOf(boundsOf(stacked)) })
  }
  const createdAll = elements.slice(state.elements.length)
  const next = {
    ...state,
    activeArtboardId: target?.id ?? state.activeArtboardId,
    elements,
    selectedIds: createdAll.map((el) => el.id),
  }
  const warnings = await layoutWarnings(next, createdAll)
  return { result: withWarnings({ copies }, warnings), next, mutates: true }
}

const ALIGN_MODES: AlignMode[] = ['left', 'center', 'right', 'top', 'middle', 'bottom']

async function arrangeElements(state: AgentState, params: Params): Promise<AgentOutcome> {
  // Each entry is one unit: a group id moves its group, an element id moves just that element.
  const byId = new Map(state.elements.map((el) => [el.id, el]))
  const unitIds = idList(params).map((id) => resolveIds(state, [id]).map((el) => el.id))
  const memberIds = [...new Set(unitIds.flat())]
  const board = singleArtboard(state, memberIds.map((id) => byId.get(id)!), 'arrange_elements')
  const align = str(params, 'align') as AlignMode | undefined
  const distribute = str(params, 'distribute') as DistributeAxis | undefined
  const gap = num(params, 'gap')
  if (align && !ALIGN_MODES.includes(align)) fail(`"align" must be one of ${ALIGN_MODES.join(', ')}`)
  if (distribute && distribute !== 'horizontal' && distribute !== 'vertical') fail('"distribute" must be "horizontal" or "vertical"')
  if (!align && !distribute) fail('Pass align and/or distribute')
  const relativeTo = str(params, 'relativeTo') ?? (unitIds.length === 1 ? 'artboard' : 'selection')
  if (relativeTo !== 'selection' && relativeTo !== 'artboard') fail('"relativeTo" must be "selection" or "artboard"')
  if (relativeTo === 'selection' && unitIds.length < 2) fail('Aligning a single unit needs relativeTo: "artboard"')

  let elements = state.elements
  const current = new Map(byId)
  const units = () => unitIds.map((ids) => unitOf(ids.map((id) => current.get(id)!)))
  const commit = (next: WireElement[]) => {
    elements = next
    for (const el of next) if (current.has(el.id)) current.set(el.id, el)
  }
  const frame = { x: 0, y: 0, w: board.width, h: board.height }

  if (distribute) {
    const horizontal = distribute === 'horizontal'
    if (gap == null && relativeTo === 'selection' && unitIds.length < 3) {
      fail('Distributing between the outermost units needs at least three; pass gap to space two')
    }
    if (relativeTo === 'artboard' && gap == null) {
      // Equal space before, between and after the units, across the artboard.
      const list = units()
      const occupied = list.reduce((sum, u) => sum + (horizontal ? u.bounds.w : u.bounds.h), 0)
      const spacing = ((horizontal ? frame.w : frame.h) - occupied) / (list.length + 1)
      commit(distributeUnits(elements, list, distribute, spacing))
      const first = units().reduce((a, b) => ((horizontal ? a.bounds.x < b.bounds.x : a.bounds.y < b.bounds.y) ? a : b))
      const shift = Math.round(spacing - (horizontal ? first.bounds.x : first.bounds.y))
      const pinned = new Set(units().filter((u) => u.locked).flatMap((u) => u.ids))
      commit(
        elements.map((el) =>
          memberIds.includes(el.id) && !pinned.has(el.id)
            ? { ...el, x: el.x + (horizontal ? shift : 0), y: el.y + (horizontal ? 0 : shift) }
            : el,
        ),
      )
    } else {
      commit(distributeUnits(elements, units(), distribute, gap))
    }
  }
  if (align) commit(alignUnits(elements, units(), align, relativeTo === 'artboard' ? frame : undefined))

  const moved = memberIds.map((id) => current.get(id)!).filter((el) => el !== byId.get(el.id))
  const warnings: string[] = []
  const lockedUnits = units().filter((u) => u.locked)
  if (lockedUnits.length) warnings.push(`Locked units stayed in place: ${lockedUnits.map((u) => u.ids.join('+')).join(', ')}`)
  const next = { ...state, elements }
  warnings.push(...(await layoutWarnings(next, moved)))
  return {
    result: withWarnings(
      { moved: moved.map((el) => el.id), box: boxOf(boundsOf(memberIds.map((id) => current.get(id)!))) },
      warnings,
    ),
    next,
    mutates: true,
  }
}

function groupCommand(state: AgentState, params: Params): AgentOutcome {
  const targets = resolveIds(state, idList(params))
  singleArtboard(state, targets, 'group_elements')
  const ids = targets.map((el) => el.id)
  let elements = groupElements(state.elements, ids)
  let groupId = elements.find((el) => el.id === ids[0])?.groupId
  if (elements === state.elements || !groupId) {
    fail('Nothing to group: pick at least two elements or groups that are not already one group')
  }
  const wanted = suppliedId(state, params.id, '"id"')
  if (wanted) {
    const old = groupId
    elements = elements.map((el) => (el.groupId === old ? { ...el, groupId: wanted } : el))
    groupId = wanted
  }
  const name = str(params, 'name')
  if (name) elements = renameGroup(elements, groupId, name)
  const kind = str(params, 'kind')
  if (kind) elements = elements.map((el) => (el.groupId === groupId ? { ...el, groupKind: kind } : el))
  const members = elements.filter((el) => el.groupId === groupId)
  return {
    result: { groupId, ids: members.map((el) => el.id), box: boxOf(boundsOf(members)) },
    next: { ...state, elements, selectedIds: members.map((el) => el.id) },
    mutates: true,
  }
}

function ungroupCommand(state: AgentState, params: Params): AgentOutcome {
  const groupId = str(params, 'groupId', true)
  const members = state.elements.filter((el) => el.groupId === groupId)
  if (!members.length) fail(`Unknown group "${groupId}"`)
  return {
    result: { ungrouped: groupId, ids: members.map((el) => el.id) },
    next: { ...state, elements: ungroup(state.elements, groupId) },
    mutates: true,
  }
}

const REORDER = {
  front: bringToFront,
  back: sendToBack,
  forward: bringForward,
  backward: sendBackward,
}

function reorderCommand(state: AgentState, params: Params): AgentOutcome {
  const targets = resolveIds(state, idList(params))
  const ids = targets.map((el) => el.id)
  const action = str(params, 'action', true) as keyof typeof REORDER
  const fn = REORDER[action]
  if (!fn) fail('"action" must be one of front, back, forward, backward')
  let elements = state.elements
  for (const boardId of new Set(targets.map((el) => el.artboardId))) {
    elements = mapArtboardElements(elements, boardId, (scoped) => fn(scoped, ids))
  }
  const z = Object.fromEntries(elements.filter((el) => ids.includes(el.id)).map((el) => [el.id, el.z]))
  return { result: { action, z }, next: { ...state, elements }, mutates: true }
}

// ---- Widgets and components --------------------------------------------------

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

async function insertWidget(state: AgentState, params: Params): Promise<AgentOutcome> {
  const board = requireArtboard(state, str(params, 'artboardId'))
  const kind = str(params, 'kind', true)
  let parts: LayoutPart[]
  let groupKind: string
  let groupName: string
  if (isComposedKind(kind)) {
    parts = composedParts(kind)
    groupKind = kind
    groupName = COMPOSED_TYPES.find((c) => c.type === kind)?.label ?? kind
  } else {
    const def = state.components.find((c) => c.id === kind || c.name.toLowerCase() === kind.toLowerCase())
    if (!def) {
      const custom = state.components.map((c) => `${c.name} (${c.id})`).join(', ') || 'none'
      fail(`Unknown widget "${kind}". Built-in kinds: ${COMPOSED_TYPES.map((c) => c.type).join(', ')}. Custom components: ${custom}.`)
    }
    parts = def.parts
    groupKind = 'custom'
    groupName = def.name
  }
  groupName = str(params, 'name') ?? groupName

  const natural = getBounds(parts)
  if (!natural) fail(`Widget "${kind}" has no parts`)
  const w = num(params, 'w')
  const h = num(params, 'h')
  if ((w != null && !(w > 0)) || (h != null && !(h > 0))) fail('w and h must be > 0')
  const size = { w: w ?? natural.w, h: h ?? natural.h }
  const anchor = str(params, 'anchor') ?? 'center'
  if (anchor !== 'center' && anchor !== 'top-left') fail('"anchor" must be "center" or "top-left"')
  const x = num(params, 'x')
  const y = num(params, 'y')
  const offset = anchor === 'center' ? 0.5 : 0
  // Coordinates the agent passes are kept (rounded to whole px); only the default spot snaps.
  const left = x == null ? snap(board.width / 2 - size.w / 2, state.snapOn) : Math.round(x - size.w * offset)
  const top = y == null ? snap(board.height / 2 - size.h / 2, state.snapOn) : Math.round(y - size.h * offset)

  const groupId = suppliedId(state, params.id, '"id"') ?? uid('grp')
  const z0 = nextZ(elementsOnArtboard(state.elements, board.id))
  const usedIds = new Set<string>()
  let created: WireElement[] = parts.map((part, i) => {
    const name = part.name || `${groupName} · ${i + 1}`
    let id = uid()
    if (params.id != null) {
      const base = `${groupId}/${slug(name) || part.type}`
      id = base
      for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`
      assertFreeId(state, id)
    }
    usedIds.add(id)
    return {
      ...part,
      id,
      name,
      x: left + part.x - natural.x,
      y: top + part.y - natural.y,
      z: z0 + i,
      artboardId: board.id,
      groupId,
      groupName,
      groupKind,
    }
  })
  if (size.w !== natural.w || size.h !== natural.h) {
    const unscaled = created
    created = scaleInto(created, { x: left, y: top, w: natural.w, h: natural.h }, { x: left, y: top, ...size }, false)
    created = await keepTextFitting(created, unscaled)
    // Square parts (round marks, check boxes, icons) stay square when the widget stretches unevenly.
    created = created.map((el, i) => {
      const part = parts[i]
      if (part.type === 'text' || part.type === 'line' || part.w !== part.h || el.w === el.h) return el
      const side = Math.min(el.w, el.h)
      return { ...el, x: Math.round(el.x + (el.w - side) / 2), y: Math.round(el.y + (el.h - side) / 2), w: side, h: side }
    })
  }

  const overrides = params.text
  if (overrides != null) {
    const texts = created.filter((el) => el.type === 'text')
    const names = texts.map((el) => `"${el.name}"`).join(', ') || 'none'
    const set = (el: WireElement, value: unknown, key: string) => {
      if (typeof value !== 'string') fail(`text["${key}"] must be a string`)
      el.text = value
    }
    if (typeof overrides === 'string') {
      if (texts.length !== 1) {
        fail(`"${kind}" has ${texts.length} text parts, so pass text as an object keyed by part name: ${names}`)
      }
      set(texts[0], overrides, texts[0].name ?? '')
    } else if (typeof overrides === 'object' && !Array.isArray(overrides)) {
      for (const [key, value] of Object.entries(overrides)) {
        const part =
          texts.find((el) => el.name === key) ?? texts.find((el) => el.name?.toLowerCase() === key.toLowerCase())
        if (!part) fail(`"${kind}" has no text part "${key}". Text parts: ${names}`)
        set(part, value, key)
      }
    } else {
      fail('"text" must be a string or an object keyed by text part name')
    }
  }
  created = created.map((el) => sanitizeElement(el))

  const next: AgentState = {
    ...state,
    activeArtboardId: board.id,
    elements: [...state.elements, ...created],
    selectedIds: created.map((el) => el.id),
  }
  const warnings = await layoutWarnings(next, created)
  return {
    result: withWarnings(
      {
        artboardId: board.id,
        groupId,
        box: boxOf(boundsOf(created)),
        parts: created.map((el) => ({ id: el.id, name: el.name, type: el.type })),
      },
      warnings,
    ),
    next,
    mutates: true,
  }
}

function findComponent(state: AgentState, key: string) {
  const def = state.components.find((c) => c.id === key || c.name.toLowerCase() === key.toLowerCase())
  if (!def) {
    fail(`Unknown component "${key}". Components: ${state.components.map((c) => `${c.name} (${c.id})`).join(', ') || 'none'}`)
  }
  return def
}

function createComponent(state: AgentState, params: Params): AgentOutcome {
  const els = resolveIds(state, idList(params))
  singleArtboard(state, els, 'create_component')
  const name = str(params, 'name', true).trim()
  if (state.components.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
    fail(`A component named "${name}" already exists; pick another name`)
  }
  const parts = selectionToParts(els)
  if (!parts) fail('These elements cannot form a component (they need a visible size)')
  const components = addComponent(state.components, parts, name)
  const def = components.at(-1)!
  const b = getBounds(def.parts)!
  return {
    result: { id: def.id, name: def.name, size: [Math.round(b.w), Math.round(b.h)], parts: def.parts.length },
    next: { ...state, components },
    mutates: true,
  }
}

function deleteComponent(state: AgentState, params: Params): AgentOutcome {
  const def = findComponent(state, str(params, 'id', true))
  return {
    result: { deleted: def.id, name: def.name },
    next: { ...state, components: removeComponent(state.components, def.id) },
    mutates: true,
  }
}

// ---- Artboards and variables -------------------------------------------------

function copyArtboard(state: AgentState, params: Params, source: Artboard): AgentOutcome {
  const id = suppliedId(state, params.id, '"id"') ?? uid('ab')
  const pos = nextArtboardPosition(state.artboards)
  const board: Artboard = {
    ...source,
    id,
    name: str(params, 'name') ?? `${source.name} copy`,
    x: num(params, 'x') ?? pos.x,
    y: num(params, 'y') ?? pos.y,
  }
  const idMap: Record<string, string> = {}
  const groupIdMap: Record<string, string> = {}
  const copies = elementsOnArtboard(state.elements, source.id).map((el) => {
    idMap[el.id] = uid()
    if (el.groupId && !groupIdMap[el.groupId]) groupIdMap[el.groupId] = uid('grp')
    return { ...el, id: idMap[el.id], artboardId: id, groupId: el.groupId ? groupIdMap[el.groupId] : null }
  })
  return {
    result: { artboard: board, elements: copies.length, idMap, groupIdMap },
    next: {
      ...state,
      artboards: [...state.artboards, board],
      activeArtboardId: id,
      elements: [...state.elements, ...copies],
      selectedIds: [],
    },
    mutates: true,
  }
}

function addArtboard(state: AgentState, params: Params): AgentOutcome {
  const copyFrom = str(params, 'copyFrom')
  if (copyFrom) return copyArtboard(state, params, requireArtboard(state, copyFrom))
  const presetId = str(params, 'presetId') || 'custom'
  const preset = FRAME_PRESETS.find((p) => p.id === presetId)
  const width = num(params, 'width') ?? preset?.width
  const height = num(params, 'height') ?? preset?.height
  if (!width || !height) fail('Pass a presetId (phone, tablet, desktop), width and height, or copyFrom')
  const id = suppliedId(state, params.id, '"id"')
  const pos = nextArtboardPosition(state.artboards)
  const board = createArtboard({
    id,
    name: str(params, 'name'),
    presetId: preset ? preset.id : 'custom',
    width,
    height,
    x: num(params, 'x') ?? pos.x,
    y: num(params, 'y') ?? pos.y,
  })
  return {
    result: { artboard: board },
    next: {
      ...state,
      artboards: [...state.artboards, board],
      activeArtboardId: board.id,
      selectedIds: [],
    },
    mutates: true,
  }
}

function updateArtboard(state: AgentState, params: Params): AgentOutcome {
  const board = requireArtboard(state, str(params, 'id', true))
  const next: Artboard = { ...board }
  const name = str(params, 'name')
  if (name) next.name = name
  const presetId = str(params, 'presetId')
  const preset = FRAME_PRESETS.find((p) => p.id === presetId)
  if (preset) Object.assign(next, { presetId: preset.id, width: preset.width, height: preset.height })
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const value = num(params, key)
    if (value == null) continue
    next[key] = value
    if (key === 'width' || key === 'height') next.presetId = 'custom'
  }
  const clean = sanitizeArtboard(next)
  return {
    result: { artboard: clean },
    next: { ...state, artboards: state.artboards.map((ab) => (ab.id === board.id ? clean : ab)) },
    mutates: true,
  }
}

function deleteArtboard(state: AgentState, params: Params): AgentOutcome {
  const board = requireArtboard(state, str(params, 'id', true))
  if (state.artboards.length <= 1) fail('Cannot delete the only artboard')
  const artboards = state.artboards.filter((ab) => ab.id !== board.id)
  const elements = state.elements.filter((el) => el.artboardId !== board.id)
  return {
    result: { deleted: board.id },
    next: {
      ...state,
      artboards,
      elements,
      activeArtboardId:
        state.activeArtboardId === board.id ? artboards[artboards.length - 1].id : state.activeArtboardId,
      selectedIds: state.selectedIds.filter((id) => elements.some((el) => el.id === id)),
    },
    mutates: true,
  }
}

function variableValue(type: string, value: unknown): string | number {
  if (type === 'color') return checkHexColor('value', value)
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('"value" of a number variable must be a finite number')
  return value
}

function setVariable(state: AgentState, params: Params): AgentOutcome {
  const id = str(params, 'id')
  const existing = id ? state.variables.find((v) => v.id === id) : undefined
  if (params.value == null) fail('Missing "value"')
  const type = str(params, 'type')

  if (existing) {
    if (type && type !== existing.type) fail(`Variable "${existing.id}" is a ${existing.type} variable; its type cannot change`)
    let variables = updateVariableValue(state.variables, existing.id, variableValue(existing.type, params.value))
    const name = str(params, 'name')
    if (name) {
      variables = variables.map((v) => (v.id === existing.id ? { ...v, name: sanitizeName(name) } : v))
    }
    const updated = variables.find((v) => v.id === existing.id)!
    const bound = state.elements.filter(
      (el) => el.fillVar === updated.id || el.fontSizeVar === updated.id || el.cornerRadiusVar === updated.id,
    )
    return {
      result: { variable: updated, boundElements: bound.length },
      next: { ...state, variables, elements: syncElementsToVariable(state.elements, updated) },
      mutates: true,
    }
  }

  if (type !== 'color' && type !== 'number') fail('"type" must be "color" or "number" when creating a variable')
  if (id) assertFreeId(state, id, new Set(state.variables.map((v) => v.id)))
  const variable = {
    ...createVariable(type, str(params, 'name', true), variableValue(type, params.value)),
    ...(id ? { id } : {}),
  }
  return {
    result: { variable },
    next: { ...state, variables: [...state.variables, variable] },
    mutates: true,
  }
}

function deleteVariable(state: AgentState, params: Params): AgentOutcome {
  const id = str(params, 'id', true)
  if (!state.variables.some((v) => v.id === id)) fail(`Unknown variable "${id}"`)
  return {
    result: { deleted: id },
    next: {
      ...state,
      variables: state.variables.filter((v) => v.id !== id),
      elements: clearVariableBindings(state.elements, id),
    },
    mutates: true,
  }
}

// ---- Selection, document, history ------------------------------------------

function selectCommand(state: AgentState, params: Params): AgentOutcome {
  const ids = Array.isArray(params.ids) ? params.ids.map(String) : []
  const targets = ids.length ? resolveIds(state, ids) : []
  const boardId = str(params, 'artboardId') || targets[0]?.artboardId
  const board = requireArtboard(state, boardId)
  const selectedIds = targets.map((el) => el.id)
  return {
    result: { selectedIds, activeArtboardId: board.id },
    next: { ...state, selectedIds, activeArtboardId: board.id },
    mutates: false,
    reveal:
      params.reveal === false
        ? undefined
        : { artboardId: board.id, rect: targets.length ? rotatedBounds(targets) : undefined },
  }
}

function replaceDocument(state: AgentState, params: Params): AgentOutcome {
  let doc
  try {
    doc = parseWireframe(params.document)
  } catch (err) {
    fail(err instanceof Error ? err.message : 'Invalid .wireframe document')
  }
  return {
    result: {
      artboards: doc.artboards.length,
      elements: doc.elements.length,
      variables: doc.variables?.length ?? 0,
    },
    next: {
      artboards: doc.artboards,
      activeArtboardId: doc.activeArtboardId,
      snapOn: doc.snapOn,
      elements: doc.elements,
      variables: doc.variables || [],
      components: doc.components || [],
      selectedIds: [],
    },
    mutates: true,
  }
}

type Command = (state: AgentState, params: Params) => AgentOutcome | Promise<AgentOutcome>

/** Commands that only transform the document; batch runs any of these. */
const EDITS: Record<string, Command> = {
  add_elements: addElements,
  update_elements: updateElements,
  delete_elements: deleteElements,
  transform_elements: transformElements,
  duplicate_elements: duplicateElements,
  arrange_elements: arrangeElements,
  group_elements: groupCommand,
  ungroup: ungroupCommand,
  reorder_elements: reorderCommand,
  insert_widget: insertWidget,
  create_component: createComponent,
  delete_component: deleteComponent,
  add_artboard: addArtboard,
  update_artboard: updateArtboard,
  delete_artboard: deleteArtboard,
  set_variable: setVariable,
  delete_variable: deleteVariable,
  select: selectCommand,
}

const READS: Record<string, Command> = {
  get_guide: () => ({ result: { guide: buildAgentGuide() } }),
  get_document: (state, params) => ({ result: documentView(state, params) }),
  get_elements: (state, params) => ({ result: getElements(state, params) }),
  get_selection: (state) => ({ result: selectionView(state) }),
  check_layout: async (state, params) => ({ result: await checkLayout(state, params) }),
  measure_text: async (_state, params) => ({ result: await measureText(params) }),
  list_widgets: (state, params) => ({ result: listWidgets(state, params) }),
  screenshot,
}

/**
 * Run edits one after another against the evolving state and apply the end result as one
 * undo step. All or nothing: the first failure discards everything before it.
 */
async function batch(state: AgentState, params: Params): Promise<AgentOutcome> {
  const commands = params.commands
  if (!Array.isArray(commands) || !commands.length) fail('"commands" must be a non-empty array of { tool, args }')
  let current = state
  let mutates = false
  let reveal: AgentOutcome['reveal']
  const results: unknown[] = []
  for (const [i, entry] of commands.entries()) {
    const { tool, args } = (entry ?? {}) as { tool?: unknown; args?: unknown }
    const command = typeof tool === 'string' ? EDITS[tool] : undefined
    if (!command) {
      fail(`commands[${i}]: "${String(tool)}" cannot run in a batch. Batchable tools: ${Object.keys(EDITS).join(', ')}`)
    }
    let outcome: AgentOutcome
    try {
      outcome = await command(current, (args ?? {}) as Params)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!(err instanceof AgentCommandError)) console.error('[agent batch]', err)
      fail(`commands[${i}] (${tool}) failed, so nothing in the batch was applied: ${message}`)
    }
    if (outcome.next) current = outcome.next
    mutates ||= Boolean(outcome.mutates)
    reveal = outcome.reveal ?? reveal
    results.push(outcome.result)
  }
  return { result: { applied: commands.length, results }, next: current, mutates, reveal }
}

/** Run one bridge command against a snapshot of the editor state. */
export async function runAgentCommand(
  state: AgentState,
  method: string,
  params: Params = {},
): Promise<AgentOutcome> {
  const command = EDITS[method] ?? READS[method]
  if (command) return command(state, params)
  switch (method) {
    case 'batch':
      return batch(state, params)
    case 'replace_document':
      return replaceDocument(state, params)
    case 'undo':
    case 'redo':
      return { result: {}, history: method }
    default:
      fail(`Unknown command "${method}"`)
  }
}
