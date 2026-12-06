import { buildAgentGuide } from './agentPrompt'
import { createArtboard, elementsOnArtboard, nextArtboardPosition } from './artboards'
import { ELEMENT_TYPES, DEFAULTS, FRAME_PRESETS } from './constants'
import {
  bringForward,
  bringToFront,
  createComposed,
  createFromParts,
  groupElements,
  isComposedKind,
  mapArtboardElements,
  nextZ,
  renameGroup,
  sendBackward,
  sendToBack,
  ungroup,
} from './elements'
import { renderArtboardPng } from './exportPng'
import { uid } from './geometry'
import type {
  Artboard,
  AtomicType,
  CustomComponentDef,
  DesignVariable,
  WireElement,
} from './types'
import {
  clearVariableBindings,
  createVariable,
  sanitizeName,
  syncElementsToVariable,
  updateVariableValue,
} from './variables'
import { parseWireframe, sanitizeArtboard, sanitizeElement, serializeWireframe } from './wireframeFormat'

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

export interface AgentOutcome {
  result: unknown
  /** New state to apply. */
  next?: AgentState
  /** Whether applying `next` changes the document (and so records an undo step). */
  mutates?: boolean
  /** Run the editor's undo instead of applying a state. */
  undo?: boolean
}

type Params = Record<string, unknown>

const ATOMIC_TYPES: AtomicType[] = [...ELEMENT_TYPES.map((t) => t.type), 'image']

/** Fields an agent may set on an element (id / z / artboardId are handled separately). */
const ELEMENT_FIELDS = [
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

export class AgentCommandError extends Error {}

function fail(message: string): never {
  throw new AgentCommandError(message)
}

function str(params: Params, key: string, required: true): string
function str(params: Params, key: string, required?: false): string | undefined
function str(params: Params, key: string, required = false): string | undefined {
  const value = params[key]
  if (value == null || value === '') {
    if (required) fail(`Missing "${key}"`)
    return undefined
  }
  if (typeof value !== 'string') fail(`"${key}" must be a string`)
  return value
}

function num(params: Params, key: string): number | undefined {
  const value = params[key]
  if (value == null) return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) fail(`"${key}" must be a number`)
  return n
}

function idList(params: Params, key = 'ids'): string[] {
  const value = params[key]
  if (!Array.isArray(value) || !value.length) fail(`"${key}" must be a non-empty array of ids`)
  return value.map(String)
}

function pickFields(raw: Params): Partial<WireElement> {
  const out: Record<string, unknown> = {}
  for (const key of ELEMENT_FIELDS) {
    if (key in raw) out[key] = raw[key]
  }
  return out as Partial<WireElement>
}

function requireArtboard(state: AgentState, id: string | undefined): Artboard {
  const board = id
    ? state.artboards.find((ab) => ab.id === id)
    : state.artboards.find((ab) => ab.id === state.activeArtboardId) || state.artboards[0]
  if (!board) fail(`No artboard "${id}". Call get_document for the artboard ids.`)
  return board
}

function requireElements(state: AgentState, ids: string[]): WireElement[] {
  const found = state.elements.filter((el) => ids.includes(el.id))
  const missing = ids.filter((id) => !found.some((el) => el.id === id))
  if (missing.length) fail(`Unknown element ids: ${missing.join(', ')}`)
  return found
}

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
  const clean = sanitizeElement(el)
  if (el.locked) clean.locked = true
  return syncBindings(clean, variables)
}

/** Strip large image data so documents stay readable for the agent. */
function summarizeImages<T extends { fillImage?: string | null }>(items: T[]): T[] {
  return items.map((item) =>
    item.fillImage
      ? { ...item, fillImage: `<image data, ${Math.round(item.fillImage.length / 1024)} KB>` }
      : item,
  )
}

function documentView(state: AgentState, params: Params) {
  const includeImages = params.includeImages === true
  const artboardId = str(params, 'artboardId')
  if (artboardId) requireArtboard(state, artboardId)
  const doc = serializeWireframe(state)
  const elements = artboardId ? doc.elements.filter((el) => el.artboardId === artboardId) : doc.elements
  // serializeWireframe drops lock state; agents should see it.
  const locked = new Set(state.elements.filter((el) => el.locked).map((el) => el.id))
  const withLocks = elements.map((el) => (locked.has(el.id) ? { ...el, locked: true } : el))
  return {
    ...doc,
    elements: includeImages ? withLocks : summarizeImages(withLocks),
    components: includeImages
      ? doc.components
      : doc.components?.map((c) => ({ ...c, parts: summarizeImages(c.parts) })),
    selectedIds: state.selectedIds,
  }
}

function addElements(state: AgentState, params: Params): AgentOutcome {
  const board = requireArtboard(state, str(params, 'artboardId'))
  const raw = params.elements
  if (!Array.isArray(raw) || !raw.length) fail('"elements" must be a non-empty array')

  const taken = new Set(state.elements.map((el) => el.id))
  let z = nextZ(elementsOnArtboard(state.elements, board.id))
  const group = params.group as { name?: string; kind?: string } | undefined
  const groupId = group ? uid('grp') : null

  const created = raw.map((item, i) => {
    if (!item || typeof item !== 'object') fail(`elements[${i}] must be an object`)
    const input = item as Params
    const type = input.type as AtomicType
    if (!ATOMIC_TYPES.includes(type)) {
      fail(`elements[${i}].type must be one of ${ATOMIC_TYPES.join(', ')}`)
    }
    const id = typeof input.id === 'string' && input.id ? input.id : uid()
    if (taken.has(id)) fail(`Element id "${id}" already exists`)
    taken.add(id)
    const d = DEFAULTS[type]
    const base: WireElement = {
      id,
      type,
      artboardId: board.id,
      x: 0,
      y: 0,
      w: d.w,
      h: d.h,
      z: typeof input.z === 'number' ? input.z : z++,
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
      ...pickFields(input),
    }
    if (groupId) {
      base.groupId = groupId
      base.groupName = group?.name || 'Group'
      base.groupKind = group?.kind || 'group'
    }
    return finishElement(base, state.variables)
  })

  const ids = created.map((el) => el.id)
  return {
    result: { artboardId: board.id, ids, groupId },
    next: {
      ...state,
      activeArtboardId: board.id,
      elements: [...state.elements, ...created],
      selectedIds: ids,
    },
    mutates: true,
  }
}

function insertWidget(state: AgentState, params: Params): AgentOutcome {
  const board = requireArtboard(state, str(params, 'artboardId'))
  const kind = str(params, 'kind', true)
  const cx = num(params, 'x') ?? board.width / 2
  const cy = num(params, 'y') ?? board.height / 2
  const z0 = nextZ(elementsOnArtboard(state.elements, board.id))
  let created: WireElement[]
  if (isComposedKind(kind)) {
    created = createComposed(kind, cx, cy, z0, state.snapOn, board.id)
  } else {
    const def = state.components.find((c) => c.id === kind || c.name === kind)
    if (!def) fail(`Unknown widget "${kind}". Use a built-in kind or a custom component id.`)
    created = createFromParts(def.parts, {
      name: def.name,
      groupKind: 'custom',
      cx,
      cy,
      startZ: z0,
      snapOn: state.snapOn,
      artboardId: board.id,
    })
  }
  const name = str(params, 'name')
  if (name) created = created.map((el) => ({ ...el, groupName: name }))
  const ids = created.map((el) => el.id)
  return {
    result: { artboardId: board.id, groupId: created[0]?.groupId ?? null, ids },
    next: {
      ...state,
      activeArtboardId: board.id,
      elements: [...state.elements, ...created],
      selectedIds: ids,
    },
    mutates: true,
  }
}

function updateElements(state: AgentState, params: Params): AgentOutcome {
  const updates = params.updates
  if (!Array.isArray(updates) || !updates.length) fail('"updates" must be a non-empty array')
  const patches = new Map<string, Partial<WireElement> & { artboardId?: string; z?: number }>()
  for (const [i, item] of updates.entries()) {
    const input = (item || {}) as Params
    const id = str(input, 'id', true)
    const patch: Partial<WireElement> = pickFields(input)
    if (input.artboardId != null) patch.artboardId = requireArtboard(state, String(input.artboardId)).id
    if (input.z != null) patch.z = Number(input.z)
    if ('type' in patch && !ATOMIC_TYPES.includes(patch.type as AtomicType)) {
      fail(`updates[${i}].type must be one of ${ATOMIC_TYPES.join(', ')}`)
    }
    // A literal value replaces a variable binding unless the binding is set too.
    if ('fill' in patch && !('fillVar' in patch)) patch.fillVar = null
    if ('fontSize' in patch && !('fontSizeVar' in patch)) patch.fontSizeVar = null
    if ('cornerRadius' in patch && !('cornerRadiusVar' in patch)) patch.cornerRadiusVar = null
    patches.set(id, { ...patches.get(id), ...patch })
  }
  requireElements(state, [...patches.keys()])
  const elements = state.elements.map((el) => {
    const patch = patches.get(el.id)
    return patch ? finishElement({ ...el, ...patch }, state.variables) : el
  })
  return {
    result: { updated: [...patches.keys()] },
    next: { ...state, elements },
    mutates: true,
  }
}

function deleteElements(state: AgentState, params: Params): AgentOutcome {
  const ids = idList(params)
  requireElements(state, ids)
  const gone = new Set(ids)
  return {
    result: { deleted: ids },
    next: {
      ...state,
      elements: state.elements.filter((el) => !gone.has(el.id)),
      selectedIds: state.selectedIds.filter((id) => !gone.has(id)),
    },
    mutates: true,
  }
}

function groupCommand(state: AgentState, params: Params): AgentOutcome {
  const ids = idList(params)
  const targets = requireElements(state, ids)
  if (new Set(targets.map((el) => el.artboardId)).size !== 1) {
    fail('Grouped elements must be on the same artboard')
  }
  let elements = groupElements(state.elements, ids)
  const groupId = elements.find((el) => el.id === ids[0])?.groupId
  if (elements === state.elements || !groupId) {
    fail('Nothing to group: pick at least two elements or groups that are not already one group')
  }
  const name = str(params, 'name')
  if (name) elements = renameGroup(elements, groupId, name)
  const kind = str(params, 'kind')
  if (kind) {
    elements = elements.map((el) => (el.groupId === groupId ? { ...el, groupKind: kind } : el))
  }
  return {
    result: { groupId },
    next: {
      ...state,
      elements,
      selectedIds: elements.filter((el) => el.groupId === groupId).map((el) => el.id),
    },
    mutates: true,
  }
}

function ungroupCommand(state: AgentState, params: Params): AgentOutcome {
  const groupId = str(params, 'groupId', true)
  if (!state.elements.some((el) => el.groupId === groupId)) fail(`Unknown group "${groupId}"`)
  return {
    result: { ungrouped: groupId },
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
  const ids = idList(params)
  const targets = requireElements(state, ids)
  const action = str(params, 'action', true) as keyof typeof REORDER
  const fn = REORDER[action]
  if (!fn) fail('"action" must be one of front, back, forward, backward')
  let elements = state.elements
  for (const boardId of new Set(targets.map((el) => el.artboardId))) {
    elements = mapArtboardElements(elements, boardId, (scoped) => fn(scoped, ids))
  }
  return { result: { reordered: ids, action }, next: { ...state, elements }, mutates: true }
}

function addArtboard(state: AgentState, params: Params): AgentOutcome {
  const presetId = str(params, 'presetId') || 'custom'
  const preset = FRAME_PRESETS.find((p) => p.id === presetId)
  const width = num(params, 'width') ?? preset?.width
  const height = num(params, 'height') ?? preset?.height
  if (!width || !height) fail('Pass a presetId (phone, tablet, desktop) or width and height')
  const id = str(params, 'id')
  if (id && state.artboards.some((ab) => ab.id === id)) fail(`Artboard id "${id}" already exists`)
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

function setVariable(state: AgentState, params: Params): AgentOutcome {
  const id = str(params, 'id')
  const existing = id ? state.variables.find((v) => v.id === id) : undefined
  const value = params.value as string | number | undefined
  if (value == null) fail('Missing "value"')

  if (existing) {
    let variables = updateVariableValue(state.variables, existing.id, value)
    const name = str(params, 'name')
    if (name) {
      variables = variables.map((v) => (v.id === existing.id ? { ...v, name: sanitizeName(name) } : v))
    }
    const updated = variables.find((v) => v.id === existing.id)!
    return {
      result: { variable: updated },
      next: { ...state, variables, elements: syncElementsToVariable(state.elements, updated) },
      mutates: true,
    }
  }

  const type = str(params, 'type', true)
  if (type !== 'color' && type !== 'number') fail('"type" must be "color" or "number"')
  const variable = { ...createVariable(type, str(params, 'name', true), value), ...(id ? { id } : {}) }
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

function selectCommand(state: AgentState, params: Params): AgentOutcome {
  const ids = Array.isArray(params.ids) ? params.ids.map(String) : []
  const targets = requireElements(state, ids)
  const boardId = str(params, 'artboardId') || targets[0]?.artboardId
  const board = boardId ? requireArtboard(state, boardId) : undefined
  return {
    result: { selectedIds: ids, activeArtboardId: board?.id ?? state.activeArtboardId },
    next: { ...state, selectedIds: ids, activeArtboardId: board?.id ?? state.activeArtboardId },
    mutates: false,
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

async function screenshot(state: AgentState, params: Params): Promise<AgentOutcome> {
  const board = requireArtboard(state, str(params, 'artboardId'))
  const dataUrl = await renderArtboardPng(board, elementsOnArtboard(state.elements, board.id))
  return {
    result: {
      artboardId: board.id,
      width: board.width,
      height: board.height,
      image: dataUrl.replace(/^data:image\/png;base64,/, ''),
      mimeType: 'image/png',
    },
  }
}

/** Run one bridge command against a snapshot of the editor state. */
export async function runAgentCommand(
  state: AgentState,
  method: string,
  params: Params = {},
): Promise<AgentOutcome> {
  switch (method) {
    case 'get_guide':
      return { result: { guide: buildAgentGuide() } }
    case 'get_document':
      return { result: documentView(state, params) }
    case 'get_selection':
      return {
        result: {
          activeArtboardId: state.activeArtboardId,
          elements: summarizeImages(state.elements.filter((el) => state.selectedIds.includes(el.id))),
        },
      }
    case 'screenshot':
      return screenshot(state, params)
    case 'add_elements':
      return addElements(state, params)
    case 'insert_widget':
      return insertWidget(state, params)
    case 'update_elements':
      return updateElements(state, params)
    case 'delete_elements':
      return deleteElements(state, params)
    case 'group_elements':
      return groupCommand(state, params)
    case 'ungroup':
      return ungroupCommand(state, params)
    case 'reorder_elements':
      return reorderCommand(state, params)
    case 'add_artboard':
      return addArtboard(state, params)
    case 'update_artboard':
      return updateArtboard(state, params)
    case 'delete_artboard':
      return deleteArtboard(state, params)
    case 'set_variable':
      return setVariable(state, params)
    case 'delete_variable':
      return deleteVariable(state, params)
    case 'select':
      return selectCommand(state, params)
    case 'replace_document':
      return replaceDocument(state, params)
    case 'undo':
      return { result: { undone: true }, undo: true }
    default:
      fail(`Unknown command "${method}"`)
  }
}
