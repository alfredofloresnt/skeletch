import { DEFAULTS, MIN_SIZE } from './constants'
import { getBounds, normalizeRect, snap, uid } from './geometry'
import { isGradient } from './paint'
import { fitPathElement } from './pathGeometry'
import type {
  AtomicType,
  ComposedKind,
  DrawTool,
  LayoutPart,
  LayerTreeRow,
  PathVertex,
  PlaceType,
  Point,
  Rect,
  WireElement,
} from './types'

let nameCounters: Record<string, number> = {}

export function resetNameCounters(): void {
  nameCounters = {}
}

function nextName(type: string): string {
  const label = type.charAt(0).toUpperCase() + type.slice(1)
  nameCounters[type] = (nameCounters[type] || 0) + 1
  return `${label} ${nameCounters[type]}`
}

function atom(type: AtomicType, overrides: Partial<LayoutPart> & Pick<LayoutPart, 'x' | 'y' | 'w' | 'h'>): LayoutPart {
  const d = DEFAULTS[type]
  return {
    type,
    fill: d.fill,
    stroke: d.stroke,
    strokeWidth: d.strokeWidth,
    opacity: d.opacity,
    cornerRadius: d.cornerRadius ?? 0,
    text: d.text,
    fontSize: d.fontSize,
    textAlign: d.textAlign || 'left',
    verticalAlign: d.verticalAlign || 'top',
    ...overrides,
  }
}

/** Image placeholder: frame rect + two diagonals (no atomic image). */
function imageParts(x: number, y: number, w: number, h: number, name = 'Image'): LayoutPart[] {
  return [
    atom('rect', { x, y, w, h, name: `${name} Frame` }),
    atom('line', { x, y, w, h, name: `${name} Diag 1` }),
    atom('line', { x, y: y + h, w, h: -h, name: `${name} Diag 2` }),
  ]
}

function textAtom(
  text: string,
  fontSize: number,
  name: string,
  box: Pick<LayoutPart, 'x' | 'y' | 'w' | 'h'>,
  overrides: Partial<LayoutPart> = {},
): LayoutPart {
  return atom('text', {
    ...box,
    text,
    fontSize,
    textAlign: 'left',
    verticalAlign: 'middle',
    name,
    ...overrides,
  })
}

const INK = '#1a1a1a'
const MUTED = 0.6

/** Relative layouts (origin top-left of composition). */
const COMPOSED_LAYOUTS: Record<ComposedKind, () => LayoutPart[]> = {
  image: () => imageParts(0, 0, 160, 120),
  input: () => [
    atom('rect', { x: 0, y: 0, w: 200, h: 40, cornerRadius: 4, name: 'Field' }),
    atom('text', {
      x: 12,
      y: 0,
      w: 176,
      h: 40,
      text: 'Placeholder',
      fontSize: 14,
      textAlign: 'left',
      verticalAlign: 'middle',
      name: 'Label',
    }),
  ],
  search: () => [
    atom('rect', { x: 0, y: 0, w: 220, h: 40, cornerRadius: 20, name: 'Field' }),
    atom('circle', { x: 12, y: 10, w: 14, h: 14, name: 'Icon' }),
    atom('line', { x: 24, y: 24, w: 6, h: 6, name: 'Handle' }),
    atom('text', {
      x: 36,
      y: 0,
      w: 168,
      h: 40,
      text: 'Search…',
      fontSize: 14,
      textAlign: 'left',
      verticalAlign: 'middle',
      name: 'Label',
    }),
  ],
  button: () => [
    atom('rect', { x: 0, y: 0, w: 120, h: 40, cornerRadius: 6, name: 'Bg' }),
    atom('text', {
      x: 0,
      y: 0,
      w: 120,
      h: 40,
      text: 'Button',
      fontSize: 14,
      textAlign: 'middle',
      verticalAlign: 'middle',
      name: 'Label',
    }),
  ],
  checkbox: () => [
    atom('rect', { x: 0, y: 2, w: 20, h: 20, cornerRadius: 2, name: 'Box' }),
    atom('line', { x: 4, y: 12, w: 5, h: 6, name: 'Check1' }),
    atom('line', { x: 9, y: 18, w: 8, h: -10, name: 'Check2' }),
    atom('text', {
      x: 28,
      y: 2,
      w: 100,
      h: 20,
      text: 'Checkbox',
      fontSize: 14,
      textAlign: 'left',
      verticalAlign: 'middle',
      name: 'Label',
    }),
  ],
  switch: () => [
    atom('rect', { x: 0, y: 0, w: 44, h: 24, cornerRadius: 12, name: 'Track' }),
    atom('circle', {
      x: 22,
      y: 2,
      w: 20,
      h: 20,
      fill: '#1a1a1a',
      name: 'Thumb',
    }),
  ],
  slider: () => [
    atom('line', { x: 0, y: 12, w: 160, h: 0, name: 'Track' }),
    atom('circle', {
      x: 104,
      y: 4,
      w: 16,
      h: 16,
      fill: '#1a1a1a',
      name: 'Thumb',
    }),
  ],
  dropdown: () => [
    atom('rect', { x: 0, y: 0, w: 180, h: 40, cornerRadius: 4, name: 'Field' }),
    atom('text', {
      x: 12,
      y: 0,
      w: 120,
      h: 40,
      text: 'Select…',
      fontSize: 14,
      textAlign: 'left',
      verticalAlign: 'middle',
      name: 'Label',
    }),
    atom('line', { x: 152, y: 16, w: 8, h: 8, name: 'Chevron L' }),
    atom('line', { x: 160, y: 24, w: 8, h: -8, name: 'Chevron R' }),
  ],
  card: () => [
    atom('rect', { x: 0, y: 0, w: 220, h: 260, cornerRadius: 8, name: 'Frame' }),
    ...imageParts(16, 16, 188, 110, 'Media'),
    atom('text', {
      x: 16,
      y: 140,
      w: 188,
      h: 24,
      text: 'Card title',
      fontSize: 16,
      textAlign: 'left',
      verticalAlign: 'top',
      name: 'Title',
    }),
    atom('text', {
      x: 16,
      y: 172,
      w: 188,
      h: 48,
      text: 'Supporting body copy for the card.',
      fontSize: 13,
      textAlign: 'left',
      verticalAlign: 'top',
      name: 'Body',
    }),
    atom('rect', { x: 16, y: 228, w: 72, h: 20, cornerRadius: 4, name: 'CTA' }),
  ],
  slideshow: () => [
    atom('rect', { x: 0, y: 0, w: 280, h: 160, cornerRadius: 6, name: 'Frame' }),
    ...imageParts(12, 12, 256, 112, 'Slide'),
    // Prev chevron <
    atom('line', { x: 20, y: 70, w: 8, h: -8, name: 'Prev L' }),
    atom('line', { x: 20, y: 70, w: 8, h: 8, name: 'Prev R' }),
    // Next chevron >
    atom('line', { x: 252, y: 62, w: 8, h: 8, name: 'Next L' }),
    atom('line', { x: 252, y: 78, w: 8, h: -8, name: 'Next R' }),
    // Dots
    atom('circle', { x: 118, y: 136, w: 8, h: 8, fill: '#1a1a1a', name: 'Dot 1' }),
    atom('circle', { x: 136, y: 136, w: 8, h: 8, name: 'Dot 2' }),
    atom('circle', { x: 154, y: 136, w: 8, h: 8, name: 'Dot 3' }),
  ],
  grid: () => {
    const cells: LayoutPart[] = []
    const cols = 2
    const rows = 2
    const cellW = 100
    const cellH = 80
    const gap = 8
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        cells.push(
          atom('rect', {
            x: c * (cellW + gap),
            y: r * (cellH + gap),
            w: cellW,
            h: cellH,
            name: `Cell ${r * cols + c + 1}`,
          }),
        )
      }
    }
    return cells
  },
  radio: () => [
    atom('circle', { x: 0, y: 2, w: 20, h: 20, name: 'Ring' }),
    atom('circle', { x: 5, y: 7, w: 10, h: 10, fill: INK, name: 'Dot' }),
    textAtom('Option', 14, 'Label', { x: 28, y: 2, w: 100, h: 20 }),
  ],
  textarea: () => [
    atom('rect', { x: 0, y: 0, w: 240, h: 96, cornerRadius: 4, name: 'Field' }),
    textAtom('Write a message…', 14, 'Placeholder', { x: 12, y: 10, w: 216, h: 60 }, {
      verticalAlign: 'top',
    }),
    atom('line', { x: 224, y: 88, w: 10, h: -10, name: 'Grip 1' }),
    atom('line', { x: 229, y: 88, w: 5, h: -5, name: 'Grip 2' }),
  ],
  tabs: () => [
    ...['Overview', 'Details', 'Reviews'].map((label, i) =>
      textAtom(label, 14, `Tab ${i + 1} label`, { x: i * 96, y: 0, w: 96, h: 36 }, {
        textAlign: 'middle',
        opacity: i === 0 ? 1 : MUTED,
      }),
    ),
    atom('line', { x: 0, y: 40, w: 288, h: 0, strokeWidth: 1, name: 'Baseline' }),
    atom('line', { x: 0, y: 38, w: 96, h: 0, strokeWidth: 4, name: 'Indicator' }),
  ],
  navbar: () => [
    atom('rect', { x: 0, y: 0, w: 720, h: 56, name: 'Bar' }),
    atom('circle', { x: 24, y: 16, w: 24, h: 24, fill: INK, name: 'Logo mark' }),
    textAtom('Brand', 16, 'Logo', { x: 56, y: 16, w: 96, h: 24 }),
    ...['Home', 'Product', 'Pricing', 'About'].map((label, i) =>
      textAtom(label, 14, `Link ${i + 1}`, { x: 232 + i * 88, y: 16, w: 88, h: 24 }, {
        textAlign: 'middle',
      }),
    ),
    atom('rect', { x: 600, y: 8, w: 104, h: 40, cornerRadius: 6, name: 'Button' }),
    textAtom('Sign up', 14, 'Button label', { x: 600, y: 8, w: 104, h: 40 }, {
      textAlign: 'middle',
    }),
  ],
  tabbar: () => [
    atom('rect', { x: 0, y: 0, w: 390, h: 64, name: 'Bar' }),
    ...['Home', 'Search', 'Saved', 'Profile'].flatMap((label, i) => {
      // Four equal slots across 390px, rounded to whole pixels.
      const left = Math.round((i * 390) / 4)
      const slot = Math.round(((i + 1) * 390) / 4) - left
      const active = i === 0
      return [
        atom('rect', {
          x: left + Math.round((slot - 24) / 2),
          y: 10,
          w: 24,
          h: 24,
          cornerRadius: 6,
          fill: active ? INK : 'transparent',
          name: `Tab ${i + 1} icon`,
        }),
        textAtom(label, 12, `Tab ${i + 1} label`, { x: left, y: 38, w: slot, h: 16 }, {
          textAlign: 'middle',
          opacity: active ? 1 : MUTED,
        }),
      ]
    }),
  ],
  list: () =>
    [0, 1, 2].flatMap((r) => {
      const top = r * 72
      const n = r + 1
      return [
        atom('circle', { x: 0, y: top, w: 40, h: 40, name: `Row ${n} avatar` }),
        textAtom(`List item ${n}`, 16, `Row ${n} title`, { x: 56, y: top, w: 264, h: 20 }),
        textAtom('Supporting text', 13, `Row ${n} subtitle`, { x: 56, y: top + 22, w: 264, h: 18 }, {
          opacity: MUTED,
        }),
        atom('line', { x: 0, y: top + 56, w: 320, h: 0, strokeWidth: 1, name: `Row ${n} divider` }),
      ]
    }),
  table: () => {
    const colW = 120
    const rowH = 40
    const rows = [
      ['Item one', 'Active', 'Jan 12', '$120'],
      ['Item two', 'Pending', 'Feb 03', '$85'],
      ['Item three', 'Done', 'Mar 21', '$240'],
    ]
    const parts: LayoutPart[] = [
      atom('rect', { x: 0, y: 0, w: colW * 4, h: rowH * 4, cornerRadius: 4, name: 'Frame' }),
      ...['Name', 'Status', 'Date', 'Amount'].map((label, c) =>
        textAtom(label, 14, `Header ${c + 1}`, { x: c * colW + 12, y: 0, w: colW - 24, h: rowH }),
      ),
      atom('line', { x: 0, y: rowH, w: colW * 4, h: 0, name: 'Header divider' }),
    ]
    rows.forEach((cells, r) => {
      const y = (r + 1) * rowH
      if (r > 0) {
        parts.push(atom('line', { x: 0, y, w: colW * 4, h: 0, strokeWidth: 1, name: `Row ${r} divider` }))
      }
      cells.forEach((text, c) => {
        parts.push(
          textAtom(text, 13, `Row ${r + 1} cell ${c + 1}`, { x: c * colW + 12, y, w: colW - 24, h: rowH }, {
            opacity: 0.8,
          }),
        )
      })
    })
    return parts
  },
  avatar: () => [
    atom('circle', { x: 0, y: 0, w: 48, h: 48, name: 'Circle' }),
    textAtom('AB', 16, 'Initials', { x: 0, y: 0, w: 48, h: 48 }, { textAlign: 'middle' }),
  ],
  badge: () => [
    atom('rect', { x: 0, y: 0, w: 56, h: 24, cornerRadius: 12, name: 'Pill' }),
    textAtom('New', 12, 'Label', { x: 0, y: 0, w: 56, h: 24 }, { textAlign: 'middle' }),
  ],
  progress: () => [
    atom('rect', { x: 0, y: 0, w: 200, h: 8, cornerRadius: 4, name: 'Track' }),
    atom('rect', { x: 0, y: 0, w: 120, h: 8, cornerRadius: 4, fill: INK, name: 'Fill' }),
  ],
  modal: () => [
    atom('rect', { x: 0, y: 0, w: 400, h: 216, cornerRadius: 8, name: 'Panel' }),
    textAtom('Dialog title', 18, 'Title', { x: 24, y: 20, w: 320, h: 32 }),
    atom('line', { x: 360, y: 28, w: 16, h: 16, name: 'Close 1' }),
    atom('line', { x: 360, y: 44, w: 16, h: -16, name: 'Close 2' }),
    textAtom(
      'Short supporting copy that explains what this dialog is for and what happens next.',
      14,
      'Body',
      { x: 24, y: 64, w: 352, h: 64 },
      { verticalAlign: 'top' },
    ),
    atom('rect', { x: 160, y: 152, w: 104, h: 40, cornerRadius: 6, name: 'Secondary button' }),
    textAtom('Cancel', 14, 'Secondary label', { x: 160, y: 152, w: 104, h: 40 }, {
      textAlign: 'middle',
    }),
    atom('rect', { x: 272, y: 152, w: 104, h: 40, cornerRadius: 6, fill: INK, name: 'Primary button' }),
    textAtom('Confirm', 14, 'Primary label', { x: 272, y: 152, w: 104, h: 40 }, {
      textAlign: 'middle',
      fill: '#ffffff',
    }),
  ],
}

export const COMPOSED_KINDS = Object.keys(COMPOSED_LAYOUTS) as ComposedKind[]

export function isComposedKind(type: string): type is ComposedKind {
  return COMPOSED_KINDS.includes(type as ComposedKind)
}

/** Fresh relative parts of a built-in widget (origin at its top-left). */
export function composedParts(kind: ComposedKind): LayoutPart[] {
  return COMPOSED_LAYOUTS[kind]()
}

/** Preview atoms for palette thumbnails (light strokes on dark panel). */
export function getPartsPreview(parts: LayoutPart[], key = 'preview'): WireElement[] {
  const els: WireElement[] = parts.map((part, i) => ({
    id: `${key}-${i}`,
    ...part,
    z: i + 1,
    artboardId: 'preview',
    groupId: null,
  }))
  const bounds = getBounds(els)
  if (!bounds) return els
  return els.map((el) => ({
    ...el,
    x: el.x - bounds.x,
    y: el.y - bounds.y,
    stroke:
      el.stroke && el.stroke !== 'transparent' && !isGradient(el.stroke) ? '#ffffff' : el.stroke,
    fill: el.type === 'text' ? '#ffffff' : el.fill,
  }))
}

/** Static preview elements for the palette (no ids/name counters). */
export function getPalettePreview(type: PlaceType): WireElement[] {
  if (isComposedKind(type)) {
    return getPartsPreview(COMPOSED_LAYOUTS[type](), `preview-${type}`)
  }
  const d = DEFAULTS[type]
  if (!d) return []
  return getPartsPreview(
    [
      {
        type,
        x: 0,
        y: 0,
        w: d.w,
        h: d.h,
        fill: d.fill,
        stroke: d.stroke,
        strokeWidth: d.strokeWidth,
        opacity: d.opacity,
        cornerRadius: d.cornerRadius ?? 0,
        text: d.text,
        fontSize: d.fontSize,
        textAlign: d.textAlign || 'left',
        verticalAlign: d.verticalAlign || 'top',
      },
    ],
    `preview-${type}`,
  )
}

export function createElement(
  type: AtomicType,
  x: number,
  y: number,
  z: number,
  snapOn: boolean,
  artboardId: string,
): WireElement {
  const defaults = DEFAULTS[type]
  const w = defaults.w
  const h = defaults.h
  return {
    id: uid(),
    type,
    name: nextName(type),
    x: snap(x - w / 2, snapOn),
    y: snap(y - h / 2, snapOn),
    w,
    h,
    z,
    artboardId,
    fill: defaults.fill,
    stroke: defaults.stroke,
    strokeWidth: defaults.strokeWidth,
    opacity: defaults.opacity,
    cornerRadius: defaults.cornerRadius ?? 0,
    text: defaults.text,
    fontSize: defaults.fontSize,
    textAlign: defaults.textAlign || 'left',
    verticalAlign: defaults.verticalAlign || 'top',
    groupId: null,
  }
}

/** Bounds for a click-drag draw from start → end (artboard local). */
export function drawnShapeBox(
  type: DrawTool,
  start: Point,
  end: Point,
  { shiftKey = false, snapOn = false }: { shiftKey?: boolean; snapOn?: boolean } = {},
): { x: number; y: number; w: number; h: number } {
  let x1 = start.x
  let y1 = start.y
  let x2 = end.x
  let y2 = end.y

  if (type === 'line') {
    let dx = x2 - x1
    let dy = y2 - y1
    if (shiftKey) {
      const len = Math.hypot(dx, dy)
      const angle = Math.atan2(dy, dx)
      const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4)
      dx = Math.cos(snapped) * len
      dy = Math.sin(snapped) * len
    }
    const sx = snap(x1, snapOn)
    const sy = snap(y1, snapOn)
    const ex = snap(x1 + dx, snapOn)
    const ey = snap(y1 + dy, snapOn)
    return { x: sx, y: sy, w: ex - sx, h: ey - sy }
  }

  let dx = x2 - x1
  let dy = y2 - y1
  if (shiftKey) {
    const size = Math.max(Math.abs(dx), Math.abs(dy))
    dx = (dx < 0 ? -1 : 1) * size
    dy = (dy < 0 ? -1 : 1) * size
  }

  const box = normalizeRect(x1, y1, dx, dy)
  const x = snap(box.x, snapOn)
  const y = snap(box.y, snapOn)
  const right = snap(box.x + box.w, snapOn)
  const bottom = snap(box.y + box.h, snapOn)
  return {
    x,
    y,
    w: Math.max(right - x, MIN_SIZE),
    h: Math.max(bottom - y, MIN_SIZE),
  }
}

/** Create an atomic shape with explicit bounds (from draw tool). */
export function createDrawnElement(
  type: DrawTool,
  box: { x: number; y: number; w: number; h: number },
  z: number,
  artboardId: string,
): WireElement {
  const defaults = DEFAULTS[type]
  return {
    id: uid(),
    type,
    name: nextName(type),
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    z,
    artboardId,
    fill: defaults.fill,
    stroke: defaults.stroke,
    strokeWidth: defaults.strokeWidth,
    opacity: defaults.opacity,
    cornerRadius: defaults.cornerRadius ?? 0,
    text: defaults.text,
    fontSize: defaults.fontSize,
    textAlign: defaults.textAlign || 'left',
    verticalAlign: defaults.verticalAlign || 'top',
    groupId: null,
  }
}

/** Create a path from artboard-local vertices (normalized into the element box). */
export function createPathElement({
  vertices,
  closed,
  z,
  artboardId,
}: {
  vertices: PathVertex[]
  closed: boolean
  z: number
  artboardId: string
}): WireElement | null {
  if (vertices.length < 2) return null
  const fitted = fitPathElement(vertices, closed)
  if (!fitted) return null
  const defaults = DEFAULTS.path
  return {
    id: uid(),
    type: 'path',
    name: nextName('path'),
    x: fitted.bounds.x,
    y: fitted.bounds.y,
    w: fitted.bounds.w,
    h: fitted.bounds.h,
    z,
    artboardId,
    fill: defaults.fill,
    stroke: defaults.stroke,
    strokeWidth: defaults.strokeWidth,
    opacity: defaults.opacity,
    cornerRadius: 0,
    pathClosed: closed,
    pathVertices: fitted.pathVertices,
    groupId: null,
  }
}

/** Build a grouped instance from relative parts, centered on (cx, cy). */
export function createFromParts(
  parts: LayoutPart[],
  {
    name,
    groupKind,
    cx,
    cy,
    startZ,
    snapOn,
    artboardId,
  }: {
    name: string
    groupKind: string
    cx: number
    cy: number
    startZ: number
    snapOn: boolean
    artboardId: string
  },
): WireElement[] {
  if (!parts.length) return []
  const bounds = getBounds(parts)
  if (!bounds) return []
  const groupId = uid('grp')
  const groupName = name
  const ox = snap(cx - bounds.w / 2, snapOn)
  const oy = snap(cy - bounds.h / 2, snapOn)

  return parts.map((part, i) => ({
    id: uid(),
    ...part,
    name: part.name || `${groupName} · ${i + 1}`,
    x: ox + part.x,
    y: oy + part.y,
    z: startZ + i,
    artboardId,
    groupId,
    groupName,
    groupKind,
  }))
}

/** Build grouped atomic elements for a composed widget, centered on (cx, cy). */
export function createComposed(
  kind: ComposedKind,
  cx: number,
  cy: number,
  startZ: number,
  snapOn: boolean,
  artboardId: string,
): WireElement[] {
  const layout = COMPOSED_LAYOUTS[kind]
  if (!layout) return []
  return createFromParts(layout(), {
    name: nextName(kind),
    groupKind: kind,
    cx,
    cy,
    startZ,
    snapOn,
    artboardId,
  })
}

/** Run a transform on one artboard's elements; leave others untouched. */
export function mapArtboardElements(
  elements: WireElement[],
  artboardId: string,
  fn: (scoped: WireElement[]) => WireElement[],
): WireElement[] {
  const scoped = elements.filter((el) => el.artboardId === artboardId)
  const others = elements.filter((el) => el.artboardId !== artboardId)
  return [...others, ...fn(scoped)]
}

export function nextZ(elements: WireElement[]): number {
  if (!elements.length) return 1
  return Math.max(...elements.map((e) => e.z)) + 1
}

export function getGroupMembers(elements: WireElement[], groupId: string): WireElement[] {
  return elements.filter((el) => el.groupId === groupId)
}

export function expandSelectionForGroups(
  elements: WireElement[],
  ids: string[],
  editingGroupId: string | null,
): string[] {
  // Two linear passes: runs on every drag frame with large selections.
  const set = new Set(ids)
  const groups = new Set<string>()
  for (const el of elements) {
    if (el.groupId && el.groupId !== editingGroupId && set.has(el.id)) groups.add(el.groupId)
  }
  if (!groups.size) return [...set]
  for (const el of elements) {
    if (el.groupId && groups.has(el.groupId)) set.add(el.id)
  }
  return [...set]
}

export function ungroup(elements: WireElement[], groupId: string): WireElement[] {
  return elements.map((el) =>
    el.groupId === groupId
      ? { ...el, groupId: null, groupName: undefined, groupKind: undefined }
      : el,
  )
}

export function scaleElementsToBounds(
  elements: WireElement[],
  origins: WireElement[],
  oldBounds: Rect,
  newBounds: Rect,
): WireElement[] {
  if (!oldBounds || oldBounds.w < 1 || oldBounds.h < 1) return elements
  const sx = newBounds.w / oldBounds.w
  const sy = newBounds.h / oldBounds.h
  const originById = new Map(origins.map((el) => [el.id, el]))
  return elements.map((el) => {
    const origin = originById.get(el.id)
    if (!origin) return el
    // Round edges (not sizes) to whole pixels so children that touched keep touching.
    const x = Math.round(newBounds.x + (origin.x - oldBounds.x) * sx)
    const y = Math.round(newBounds.y + (origin.y - oldBounds.y) * sy)
    const w = Math.round(newBounds.x + (origin.x + origin.w - oldBounds.x) * sx) - x
    const h = Math.round(newBounds.y + (origin.y + origin.h - oldBounds.y) * sy) - y
    const next: WireElement = {
      ...el,
      x,
      y,
      w: origin.type === 'line' ? w : Math.max(1, w),
      h: origin.type === 'line' ? h : Math.max(1, h),
    }
    if (origin.fontSize) next.fontSize = Math.max(8, origin.fontSize * sy)
    return next
  })
}

/** Top-level layer rows: groups + ungrouped atoms, sorted by max z desc. */
export function buildLayerTree(elements: WireElement[]): LayerTreeRow[] {
  const groups = new Map<string, Extract<LayerTreeRow, { kind: 'group' }>>()
  const singles: Extract<LayerTreeRow, { kind: 'element' }>[] = []

  for (const el of elements) {
    if (el.groupId) {
      if (!groups.has(el.groupId)) {
        groups.set(el.groupId, {
          kind: 'group',
          groupId: el.groupId,
          name: el.groupName || 'Group',
          groupKind: el.groupKind || 'group',
          children: [],
          z: el.z,
        })
      }
      const g = groups.get(el.groupId)!
      g.children.push(el)
      g.z = Math.max(g.z, el.z)
    } else {
      singles.push({ kind: 'element', el, z: el.z })
    }
  }

  for (const g of groups.values()) {
    g.children.sort((a, b) => b.z - a.z)
  }

  return [...groups.values(), ...singles].sort((a, b) => b.z - a.z)
}

/** Reorder top-level layer tree rows; remaps z across all elements.
 *  `orderedTopIds` is top-first (front → back), matching the Layers list. */
export function reorderLayerTree(elements: WireElement[], orderedTopIds: string[]): WireElement[] {
  // orderedTopIds: group:xxx or element id
  const tree = buildLayerTree(elements)
  const byKey = new Map<string, LayerTreeRow>()
  for (const row of tree) {
    const key = row.kind === 'group' ? `group:${row.groupId}` : row.el.id
    byKey.set(key, row)
  }

  const ordered = orderedTopIds.map((key) => byKey.get(key)).filter((r): r is LayerTreeRow => Boolean(r))
  // Painter's order: back → front (bottom of list → top of list)
  const flat: WireElement[] = []
  for (const row of [...ordered].reverse()) {
    if (row.kind === 'group') {
      flat.push(...[...row.children].sort((a, b) => a.z - b.z))
    } else {
      flat.push(row.el)
    }
  }

  const byId = Object.fromEntries(elements.map((e) => [e.id, e]))
  for (const el of elements) {
    if (!flat.find((f) => f.id === el.id)) flat.push(el)
  }

  return flat.map((el, i) => ({ ...byId[el.id], z: i + 1 }))
}

/** Reorder atoms inside a group (ids top-first). Keeps the group’s place in the stack. */
export function reorderGroupChildren(
  elements: WireElement[],
  groupId: string,
  orderedChildIdsTopFirst: string[],
): WireElement[] {
  const tree = buildLayerTree(elements)
  const topKeys = tree.map((row) =>
    row.kind === 'group' ? `group:${row.groupId}` : row.el.id,
  )
  const n = orderedChildIdsTopFirst.length
  const next = elements.map((el) => {
    if (el.groupId !== groupId) return el
    const idx = orderedChildIdsTopFirst.indexOf(el.id)
    if (idx < 0) return el
    return { ...el, z: n - idx }
  })
  return reorderLayerTree(next, topKeys)
}

export function reorderLayers(elements: WireElement[], orderedIdsTopFirst: string[]): WireElement[] {
  const byId = Object.fromEntries(elements.map((e) => [e.id, e]))
  const n = orderedIdsTopFirst.length
  return orderedIdsTopFirst.map((id, i) => ({
    ...byId[id],
    z: n - i,
  }))
}

export function setLayerDepth(elements: WireElement[], id: string, z: number | string): WireElement[] {
  return elements.map((el) => (el.id === id ? { ...el, z: Number(z) || 0 } : el))
}

export function bringForward(elements: WireElement[], ids: string[]): WireElement[] {
  const selected = new Set(ids)
  const sorted = [...elements].sort((a, b) => a.z - b.z)
  const result = sorted.map((el) => ({ ...el }))
  for (let i = result.length - 2; i >= 0; i--) {
    if (selected.has(result[i].id) && !selected.has(result[i + 1].id)) {
      const tmp = result[i]
      result[i] = result[i + 1]
      result[i + 1] = tmp
    }
  }
  return result.map((el, i) => ({ ...el, z: i + 1 }))
}

export function sendBackward(elements: WireElement[], ids: string[]): WireElement[] {
  const selected = new Set(ids)
  const sorted = [...elements].sort((a, b) => a.z - b.z)
  const result = sorted.map((el) => ({ ...el }))
  for (let i = 1; i < result.length; i++) {
    if (selected.has(result[i].id) && !selected.has(result[i - 1].id)) {
      const tmp = result[i]
      result[i] = result[i - 1]
      result[i - 1] = tmp
    }
  }
  return result.map((el, i) => ({ ...el, z: i + 1 }))
}

export function bringToFront(elements: WireElement[], ids: string[]): WireElement[] {
  const selected = new Set(ids)
  const others = elements.filter((e) => !selected.has(e.id)).sort((a, b) => a.z - b.z)
  const sel = elements.filter((e) => selected.has(e.id)).sort((a, b) => a.z - b.z)
  return [...others, ...sel].map((el, i) => ({ ...el, z: i + 1 }))
}

export function sendToBack(elements: WireElement[], ids: string[]): WireElement[] {
  const selected = new Set(ids)
  const others = elements.filter((e) => !selected.has(e.id)).sort((a, b) => a.z - b.z)
  const sel = elements.filter((e) => selected.has(e.id)).sort((a, b) => a.z - b.z)
  return [...sel, ...others].map((el, i) => ({ ...el, z: i + 1 }))
}

export function sharedGroupId(elements: WireElement[], ids: string[]): string | null {
  if (!ids.length) return null
  const idSet = new Set(ids)
  let gid: string | null | undefined
  let members = 0
  for (const el of elements) {
    if (!idSet.has(el.id)) continue
    if (gid === undefined) gid = el.groupId || null
    if (!gid || el.groupId !== gid) return null
    members += 1
  }
  if (!gid) return null
  let all = 0
  for (const el of elements) if (el.groupId === gid) all += 1
  return all === members ? gid : null
}

/** Top-level layer units fully covered by ids (groups count as 1). */
export function countGroupableUnits(elements: WireElement[], ids: string[]): number {
  const expanded = expandSelectionForGroups(elements, ids, null)
  if (expanded.length < 2) return 0
  if (sharedGroupId(elements, expanded)) return 0

  const selected = new Set(expanded)
  const tree = buildLayerTree(elements)
  let units = 0
  for (const row of tree) {
    if (row.kind === 'group') {
      if (row.children.every((c) => selected.has(c.id))) units += 1
    } else if (selected.has(row.el.id)) {
      units += 1
    }
  }
  return units
}

export function canGroup(elements: WireElement[], ids: string[]): boolean {
  return countGroupableUnits(elements, ids) >= 2
}

/** Merge selected top-level units into one group (composed widgets stay groups until regrouped). */
export function groupElements(elements: WireElement[], ids: string[]): WireElement[] {
  const expanded = expandSelectionForGroups(elements, ids, null)
  if (expanded.length < 2) return elements
  if (sharedGroupId(elements, expanded)) return elements
  if (countGroupableUnits(elements, ids) < 2) return elements

  const newId = uid('grp')
  const newName = nextName('group')
  const selected = new Set(expanded)

  return elements.map((el) =>
    selected.has(el.id)
      ? {
          ...el,
          groupId: newId,
          groupName: newName,
          groupKind: 'group',
        }
      : el,
  )
}

export function renameGroup(elements: WireElement[], groupId: string, name: string): WireElement[] {
  return elements.map((el) =>
    el.groupId === groupId ? { ...el, groupName: name } : el,
  )
}

/** Clone selected elements with new ids/groups, offset by (dx, dy). */
export function duplicateElements(
  elements: WireElement[],
  ids: string[],
  dx = 16,
  dy = 16,
): { elements: WireElement[]; ids: string[] } {
  const selected = elements.filter((el) => ids.includes(el.id))
  if (!selected.length) return { elements: [], ids: [] }

  const groupMap = new Map<string, string>()
  let z = nextZ(elements)
  const created = selected.map((el) => {
    let groupId = el.groupId ?? null
    if (groupId) {
      if (!groupMap.has(groupId)) groupMap.set(groupId, uid('grp'))
      groupId = groupMap.get(groupId)!
    }
    const copy: WireElement = {
      ...el,
      id: uid(),
      x: el.x + dx,
      y: el.y + dy,
      z: z++,
      groupId,
    }
    return copy
  })

  return { elements: created, ids: created.map((el) => el.id) }
}
