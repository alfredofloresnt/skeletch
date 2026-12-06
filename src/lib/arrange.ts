import { rotatedAabb } from './geometry'
import type { Rect, WireElement } from './types'

export type AlignMode = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'
export type DistributeAxis = 'horizontal' | 'vertical'

/** Elements that move together: a whole group, or one ungrouped element. */
export type ArrangeUnit = {
  ids: string[]
  bounds: Rect
  locked: boolean
}

function unionRect(rects: Rect[]): Rect {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of rects) {
    minX = Math.min(minX, r.x)
    minY = Math.min(minY, r.y)
    maxX = Math.max(maxX, r.x + r.w)
    maxY = Math.max(maxY, r.y + r.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/** Units touched by `ids`, in first-mention order; grouped ids pull in their whole group. */
function arrangeUnits(elements: WireElement[], ids: string[]): ArrangeUnit[] {
  const byId = new Map(elements.map((el) => [el.id, el]))
  const seen = new Set<string>()
  const units: ArrangeUnit[] = []
  for (const id of ids) {
    const el = byId.get(id)
    if (!el) continue
    const key = el.groupId ? `g:${el.groupId}` : `e:${el.id}`
    if (seen.has(key)) continue
    seen.add(key)
    units.push(unitOf(el.groupId ? elements.filter((m) => m.groupId === el.groupId) : [el]))
  }
  return units
}

/** A unit made of exactly these elements (callers that decide grouping themselves). */
export function unitOf(members: WireElement[]): ArrangeUnit {
  return {
    ids: members.map((m) => m.id),
    bounds: unionRect(members.map((m) => rotatedAabb(m))),
    locked: members.some((m) => m.locked),
  }
}

/** How many independently movable units `ids` covers (a group counts once). */
export function countArrangeUnits(elements: WireElement[], ids: string[]): number {
  return arrangeUnits(elements, ids).length
}

/** Shift each unit by its delta; whole-pixel moves keep edges crisp. */
function applyDeltas(
  elements: WireElement[],
  moves: { unit: ArrangeUnit; dx: number; dy: number }[],
): WireElement[] {
  const delta = new Map<string, { dx: number; dy: number }>()
  for (const { unit, dx, dy } of moves) {
    const rx = Math.round(dx)
    const ry = Math.round(dy)
    if (unit.locked || (!rx && !ry)) continue
    for (const id of unit.ids) delta.set(id, { dx: rx, dy: ry })
  }
  if (!delta.size) return elements
  return elements.map((el) => {
    const d = delta.get(el.id)
    return d ? { ...el, x: el.x + d.dx, y: el.y + d.dy } : el
  })
}

/** Align the units among `ids` to the bounds of the selection, or to `frame` when given (artboard-local rect). Returns the full elements array with moved elements replaced. */
export function alignElements(
  elements: WireElement[],
  ids: string[],
  mode: AlignMode,
  frame?: Rect,
): WireElement[] {
  return alignUnits(elements, arrangeUnits(elements, ids), mode, frame)
}

export function alignUnits(
  elements: WireElement[],
  units: ArrangeUnit[],
  mode: AlignMode,
  frame?: Rect,
): WireElement[] {
  if (!units.length) return elements
  const target = frame ?? unionRect(units.map((u) => u.bounds))
  const moves = units.map((unit) => {
    const b = unit.bounds
    switch (mode) {
      case 'left':
        return { unit, dx: target.x - b.x, dy: 0 }
      case 'center':
        return { unit, dx: target.x + target.w / 2 - (b.x + b.w / 2), dy: 0 }
      case 'right':
        return { unit, dx: target.x + target.w - (b.x + b.w), dy: 0 }
      case 'top':
        return { unit, dx: 0, dy: target.y - b.y }
      case 'middle':
        return { unit, dx: 0, dy: target.y + target.h / 2 - (b.y + b.h / 2) }
      case 'bottom':
        return { unit, dx: 0, dy: target.y + target.h - (b.y + b.h) }
    }
  })
  return applyDeltas(elements, moves)
}

/** Space units evenly along the axis between the outermost two, or with a fixed `gap` px between neighbours starting from the first. */
export function distributeElements(
  elements: WireElement[],
  ids: string[],
  axis: DistributeAxis,
  gap?: number,
): WireElement[] {
  return distributeUnits(elements, arrangeUnits(elements, ids), axis, gap)
}

export function distributeUnits(
  elements: WireElement[],
  unitsInput: ArrangeUnit[],
  axis: DistributeAxis,
  gap?: number,
): WireElement[] {
  const horizontal = axis === 'horizontal'
  const start = (r: Rect) => (horizontal ? r.x : r.y)
  const size = (r: Rect) => (horizontal ? r.w : r.h)
  const units = [...unitsInput].sort(
    (a, b) =>
      start(a.bounds) - start(b.bounds) ||
      start(a.bounds) + size(a.bounds) - (start(b.bounds) + size(b.bounds)),
  )
  if (units.length < 2) return elements

  let spacing = gap
  if (spacing == null) {
    if (units.length < 3) return elements
    const first = units[0].bounds
    const last = units[units.length - 1].bounds
    const span = start(last) + size(last) - start(first)
    const occupied = units.reduce((sum, u) => sum + size(u.bounds), 0)
    spacing = (span - occupied) / (units.length - 1)
  }

  // Walk from the first unit; a locked unit stays put and the next one follows its real edge.
  const moves: { unit: ArrangeUnit; dx: number; dy: number }[] = []
  let cursor = start(units[0].bounds) + size(units[0].bounds) + spacing
  for (const unit of units.slice(1)) {
    const placed = unit.locked ? start(unit.bounds) : cursor
    const shift = placed - start(unit.bounds)
    moves.push({ unit, dx: horizontal ? shift : 0, dy: horizontal ? 0 : shift })
    cursor = placed + size(unit.bounds) + spacing
  }
  return applyDeltas(elements, moves)
}
