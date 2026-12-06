import type { AlignMode, DistributeAxis } from '../lib/arrange'
import './ArrangeBar.css'

type ArrangeBarProps = {
  /** Movable units in the selection (a group counts once); one unit aligns to the artboard. */
  unitCount: number
  onAlign: (mode: AlignMode) => void
  onDistribute: (axis: DistributeAxis) => void
}

const ALIGN_BUTTONS: [AlignMode, string][] = [
  ['left', 'Align left'],
  ['center', 'Align horizontal centers'],
  ['right', 'Align right'],
  ['top', 'Align top'],
  ['middle', 'Align vertical centers'],
  ['bottom', 'Align bottom'],
]

const DISTRIBUTE_BUTTONS: [DistributeAxis, string][] = [
  ['horizontal', 'Distribute horizontally'],
  ['vertical', 'Distribute vertically'],
]

export default function ArrangeBar({ unitCount, onAlign, onDistribute }: ArrangeBarProps) {
  const target = unitCount > 1 ? 'selection' : 'artboard'
  return (
    <div className="inspector-section arrange-bar">
      <label className="field-label">Align to {target}</label>
      <div className="btn-row btn-row--icons arrange-bar-row">
        {ALIGN_BUTTONS.map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            className="btn-ghost btn-icon"
            title={label}
            aria-label={label}
            disabled={unitCount < 1}
            onClick={() => onAlign(mode)}
          >
            <ArrangeIcon shape={ALIGN_ICONS[mode]} />
          </button>
        ))}
        <span className="arrange-bar-divider" aria-hidden />
        {DISTRIBUTE_BUTTONS.map(([axis, label]) => (
          <button
            key={axis}
            type="button"
            className="btn-ghost btn-icon"
            title={unitCount < 3 ? `${label} (select 3 or more)` : label}
            aria-label={label}
            disabled={unitCount < 3}
            onClick={() => onDistribute(axis)}
          >
            <ArrangeIcon shape={DISTRIBUTE_ICONS[axis]} />
          </button>
        ))}
      </div>
    </div>
  )
}

/** Guide lines and boxes on a 20×20 grid; vertical variants are the horizontal ones transposed. */
type IconShape = { lines: number[][]; boxes: number[][] }

const transpose = ({ lines, boxes }: IconShape): IconShape => ({
  lines: lines.map(([x1, y1, x2, y2]) => [y1, x1, y2, x2]),
  boxes: boxes.map(([x, y, w, h]) => [y, x, h, w]),
})

const ALIGN_LEFT: IconShape = { lines: [[3, 3, 3, 17]], boxes: [[5.5, 5, 10, 3.5], [5.5, 11.5, 6, 3.5]] }
const ALIGN_CENTER: IconShape = { lines: [[10, 3, 10, 17]], boxes: [[4.5, 5, 11, 3.5], [6.5, 11.5, 7, 3.5]] }
const ALIGN_RIGHT: IconShape = { lines: [[17, 3, 17, 17]], boxes: [[4.5, 5, 10, 3.5], [8.5, 11.5, 6, 3.5]] }
const DISTRIBUTE_H: IconShape = {
  lines: [
    [3, 3, 3, 17],
    [17, 3, 17, 17],
  ],
  boxes: [[8, 6, 4, 8]],
}

const ALIGN_ICONS: Record<AlignMode, IconShape> = {
  left: ALIGN_LEFT,
  center: ALIGN_CENTER,
  right: ALIGN_RIGHT,
  top: transpose(ALIGN_LEFT),
  middle: transpose(ALIGN_CENTER),
  bottom: transpose(ALIGN_RIGHT),
}

const DISTRIBUTE_ICONS: Record<DistributeAxis, IconShape> = {
  horizontal: DISTRIBUTE_H,
  vertical: transpose(DISTRIBUTE_H),
}

function ArrangeIcon({ shape }: { shape: IconShape }) {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
      {shape.lines.map(([x1, y1, x2, y2], i) => (
        <line
          key={`l${i}`}
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      ))}
      {shape.boxes.map(([x, y, w, h], i) => (
        <rect
          key={`b${i}`}
          x={x}
          y={y}
          width={w}
          height={h}
          rx="0.75"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.25"
        />
      ))}
    </svg>
  )
}
