import {
  memo,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { DEFAULTS } from '../lib/constants'
import {
  resizeCursorForHandle,
  rotateCursorForHandle,
  type CornerHandle,
} from '../lib/geometry'
import {
  cssBackgroundPaint,
  isGradient,
  isVisiblePaint,
  parsePaint,
  svgLinearPoints,
  svgPaintAttr,
  toSolidCssColor,
} from '../lib/paint'
import { ensureFontLoaded, fontStack } from '../lib/fonts'
import { pathVerticesToD } from '../lib/pathGeometry'
import { shadowFilter } from '../lib/shadow'
import {
  DEFAULT_FONT_SIZE,
  DEFAULT_FONT_WEIGHT,
  DEFAULT_LINE_HEIGHT,
  lineHeightPx,
} from '../lib/textMeasure'
import type { Rect, ResizeHandle, WireElement as WireElementModel } from '../lib/types'

export type { CornerHandle }

function rotationStyle(rotation?: number): CSSProperties {
  if (!rotation) return {}
  return {
    transform: `rotate(${rotation}deg)`,
    transformOrigin: 'center center',
  }
}

/**
 * Stroke centered on the box edge (half inside, half outside), so shapes placed edge to edge
 * share one line instead of doubling it. An inset outline follows border-radius and skips layout.
 */
function centeredStrokeStyle(sw: number, color: string): CSSProperties {
  return { outline: `${sw}px solid ${color}`, outlineOffset: -sw / 2 }
}

function fillImageStyle(src?: string | null): CSSProperties {
  if (!src) return {}
  return {
    backgroundImage: `url(${JSON.stringify(src)})`,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
    backgroundRepeat: 'no-repeat',
    backgroundColor: 'transparent',
  }
}

function SvgGradientDef({
  id,
  value,
  line,
}: {
  id: string
  value: string
  /** When set, paint along this line in user space (avoids degenerate line bboxes). */
  line?: { x1: number; y1: number; x2: number; y2: number }
}) {
  const paint = parsePaint(value)
  if (paint.mode === 'solid') return null
  const stops = paint.stops.map((s, i) => (
    <stop key={i} offset={`${Math.round(s.offset * 100)}%`} stopColor={s.color} />
  ))
  if (line) {
    if (paint.mode === 'linear') {
      return (
        <linearGradient
          id={id}
          gradientUnits="userSpaceOnUse"
          x1={line.x1}
          y1={line.y1}
          x2={line.x2}
          y2={line.y2}
        >
          {stops}
        </linearGradient>
      )
    }
    const cx = (line.x1 + line.x2) / 2
    const cy = (line.y1 + line.y2) / 2
    const r = Math.max(Math.hypot(line.x2 - line.x1, line.y2 - line.y1) / 2, 1)
    return (
      <radialGradient id={id} gradientUnits="userSpaceOnUse" cx={cx} cy={cy} r={r}>
        {stops}
      </radialGradient>
    )
  }
  if (paint.mode === 'linear') {
    const pts = svgLinearPoints(paint.angle)
    return (
      <linearGradient
        id={id}
        gradientUnits="objectBoundingBox"
        x1={pts.x1}
        y1={pts.y1}
        x2={pts.x2}
        y2={pts.y2}
      >
        {stops}
      </linearGradient>
    )
  }
  return (
    <radialGradient id={id} gradientUnits="objectBoundingBox" cx="0.5" cy="0.5" r="0.5">
      {stops}
    </radialGradient>
  )
}

function SvgPaintDefs({
  idPrefix,
  fill,
  stroke,
  line,
}: {
  idPrefix: string
  fill?: string | null
  stroke?: string | null
  line?: { x1: number; y1: number; x2: number; y2: number }
}) {
  return (
    <defs>
      {fill && isGradient(fill) ? <SvgGradientDef id={`${idPrefix}-fill`} value={fill} /> : null}
      {stroke && isGradient(stroke) ? (
        <SvgGradientDef id={`${idPrefix}-stroke`} value={stroke} line={line} />
      ) : null}
    </defs>
  )
}

function ImagePlaceholder({
  stroke,
  strokeWidth,
}: {
  stroke?: string
  strokeWidth?: number
}) {
  const s = stroke ?? DEFAULTS.image.stroke
  const sw = strokeWidth ?? DEFAULTS.image.strokeWidth
  const strokePaint = isVisiblePaint(s) ? toSolidCssColor(s) : 'none'
  return (
    <svg className="el-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
      <rect
        x="1"
        y="1"
        width="98"
        height="98"
        fill="none"
        stroke={strokePaint}
        strokeWidth={sw}
        vectorEffect="non-scaling-stroke"
      />
      <line
        x1="1"
        y1="1"
        x2="99"
        y2="99"
        stroke={strokePaint}
        strokeWidth={sw}
        vectorEffect="non-scaling-stroke"
      />
      <line
        x1="99"
        y1="1"
        x2="1"
        y2="99"
        stroke={strokePaint}
        strokeWidth={sw}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

function TextWireElement({
  el,
  style,
  selected,
  editing,
  onPointerDown,
  onCommitText,
  onCancelTextEdit,
}: {
  el: WireElementModel
  style: CSSProperties
  selected?: boolean
  editing?: boolean
  onPointerDown?: (e: ReactPointerEvent, id: string) => void
  onCommitText?: (id: string, text: string) => void
  onCancelTextEdit?: (id: string) => void
}) {
  const vAlign = el.verticalAlign || 'top'
  const [draft, setDraft] = useState(el.text || '')
  const committed = useRef(false)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const editSession = editing ? `${el.id}:${el.text || ''}` : null

  useEffect(() => {
    if (!editSession) return
    const text = editSession.slice(editSession.indexOf(':') + 1)
    setDraft(text)
    committed.current = false
    const timer = window.setTimeout(() => {
      const node = areaRef.current
      if (!node) return
      node.focus()
      node.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [editSession])

  // The browser swaps the face in by itself; the epoch only re-measures the editor height.
  const [fontEpoch, setFontEpoch] = useState(0)
  useEffect(() => {
    let live = true
    void ensureFontLoaded(el.fontFamily, el.fontWeight, el.italic).then(() => {
      if (live) setFontEpoch((n) => n + 1)
    })
    return () => {
      live = false
    }
  }, [el.fontFamily, el.fontWeight, el.italic])

  // Keep editor height to content so parent flex vertical-align matches committed text.
  useEffect(() => {
    if (!editing) return
    const node = areaRef.current
    if (!node) return
    const min = lineHeightPx(el)
    node.style.height = '0px'
    node.style.height = `${Math.max(node.scrollHeight, min)}px`
  }, [editing, draft, el, fontEpoch])

  // Keep in step with paintText in exportPng.ts (PNG export and agent screenshots).
  const textStyle: CSSProperties = {
    fontSize: el.fontSize || DEFAULT_FONT_SIZE,
    fontFamily: fontStack(el.fontFamily),
    fontWeight: el.fontWeight || DEFAULT_FONT_WEIGHT,
    fontStyle: el.italic ? 'italic' : 'normal',
    textDecoration: el.underline ? 'underline' : 'none',
    letterSpacing: el.letterSpacing ? `${el.letterSpacing}px` : 'normal',
    color: el.fill,
    lineHeight: el.lineHeight || DEFAULT_LINE_HEIGHT,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    display: 'block',
    width: '100%',
    textAlign: el.textAlign === 'middle' ? 'center' : el.textAlign || 'left',
  }

  const confirm = () => {
    if (committed.current) return
    committed.current = true
    onCommitText?.(el.id, draft)
  }

  const cancel = () => {
    if (committed.current) return
    committed.current = true
    onCancelTextEdit?.(el.id)
  }

  return (
    <div
      className={`wire-el wire-el--text${selected ? ' is-selected' : ''}${editing ? ' is-editing' : ''}`}
      style={{
        ...style,
        display: 'flex',
        flexDirection: 'column',
        justifyContent:
          vAlign === 'middle' ? 'center' : vAlign === 'bottom' ? 'flex-end' : 'flex-start',
      }}
      data-id={el.id}
      onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
    >
      {editing ? (
        <textarea
          ref={areaRef}
          aria-label="Edit text"
          className="wire-el-text-editor"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={confirm}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Escape') {
              e.preventDefault()
              cancel()
            }
          }}
          style={textStyle}
        />
      ) : (
        <span style={textStyle}>{el.text || 'Text'}</span>
      )}
    </div>
  )
}

type WireElementProps = {
  el: WireElementModel
  selected?: boolean
  editing?: boolean
  onPointerDown?: (e: ReactPointerEvent, id: string) => void
  onCommitText?: (id: string, text: string) => void
  onCancelTextEdit?: (id: string) => void
  dimmed?: boolean
}

function WireElement({
  el,
  selected,
  editing,
  onPointerDown,
  onCommitText,
  onCancelTextEdit,
  dimmed,
}: WireElementProps) {
  const style: CSSProperties = {
    left: el.x,
    top: el.y,
    width: Math.max(el.w, 1),
    height: Math.max(Math.abs(el.h) || (el.type === 'line' ? 1 : el.h), 1),
    zIndex: el.z,
    opacity: dimmed ? Math.min(el.opacity ?? 1, 1) * 0.28 : el.opacity,
    filter: shadowFilter(el.shadows, el.rotation),
    ...rotationStyle(el.rotation),
  }

  if (el.type === 'line') {
    const x2 = el.w
    const y2 = el.h
    const minX = Math.min(0, x2)
    const minY = Math.min(0, y2)
    const boxW = Math.max(Math.abs(x2), 1)
    const boxH = Math.max(Math.abs(y2), 1)
    return (
      <div
        className={`wire-el wire-el--line${selected ? ' is-selected' : ''}`}
        style={{
          left: el.x + minX,
          top: el.y + minY,
          width: boxW,
          height: boxH,
          zIndex: el.z,
          opacity: dimmed ? Math.min(el.opacity ?? 1, 1) * 0.28 : el.opacity,
          filter: style.filter,
          ...rotationStyle(el.rotation),
        }}
        data-id={el.id}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
      >
        <svg className="el-svg" width={boxW} height={boxH} viewBox={`0 0 ${boxW} ${boxH}`}>
          <SvgPaintDefs
            idPrefix={el.id}
            stroke={el.stroke}
            line={{ x1: 0 - minX, y1: 0 - minY, x2: x2 - minX, y2: y2 - minY }}
          />
          <line
            x1={0 - minX}
            y1={0 - minY}
            x2={x2 - minX}
            y2={y2 - minY}
            stroke={svgPaintAttr(el.stroke, `${el.id}-stroke`)}
            strokeWidth={el.strokeWidth}
          />
        </svg>
      </div>
    )
  }

  if (el.type === 'text') {
    return (
      <TextWireElement
        el={el}
        style={style}
        selected={selected}
        editing={editing}
        onPointerDown={onPointerDown}
        onCommitText={onCommitText}
        onCancelTextEdit={onCancelTextEdit}
      />
    )
  }

  if (el.type === 'circle') {
    const sw = el.strokeWidth || 0
    const hasStroke = sw > 0 && isVisiblePaint(el.stroke)
    if (hasStroke && isGradient(el.stroke)) {
      return (
        <div
          className={`wire-el wire-el--circle${selected ? ' is-selected' : ''}`}
          style={style}
          data-id={el.id}
          onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
        >
          {el.fillImage ? (
            <div
              className="wire-el-fill-image"
              style={{
                ...fillImageStyle(el.fillImage),
                borderRadius: '50%',
              }}
              aria-hidden
            />
          ) : null}
          <svg className="el-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
            <SvgPaintDefs idPrefix={el.id} fill={el.fill} stroke={el.stroke} />
            <ellipse
              cx="50"
              cy="50"
              rx="50"
              ry="50"
              fill={el.fillImage ? 'none' : svgPaintAttr(el.fill, `${el.id}-fill`)}
              stroke={svgPaintAttr(el.stroke, `${el.id}-stroke`)}
              strokeWidth={sw}
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        </div>
      )
    }
    return (
      <div
        className={`wire-el wire-el--circle${selected ? ' is-selected' : ''}`}
        style={{
          ...style,
          borderRadius: '50%',
          ...(hasStroke ? centeredStrokeStyle(sw, toSolidCssColor(el.stroke)) : null),
          background: el.fillImage ? undefined : cssBackgroundPaint(el.fill),
          ...fillImageStyle(el.fillImage),
          overflow: 'hidden',
        }}
        data-id={el.id}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
      />
    )
  }

  if (el.type === 'triangle') {
    const sw = el.strokeWidth || 0
    const hasStroke = sw > 0 && isVisiblePaint(el.stroke)
    return (
      <div
        className={`wire-el wire-el--triangle${selected ? ' is-selected' : ''}`}
        style={style}
        data-id={el.id}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
      >
        {el.fillImage ? (
          <div
            className="wire-el-fill-image"
            style={{
              ...fillImageStyle(el.fillImage),
              clipPath: 'polygon(50% 0%, 100% 100%, 0% 100%)',
            }}
            aria-hidden
          />
        ) : null}
        <svg className="el-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
          <SvgPaintDefs idPrefix={el.id} fill={el.fill} stroke={el.stroke} />
          <polygon
            points="50,0 100,100 0,100"
            fill={el.fillImage ? 'none' : svgPaintAttr(el.fill, `${el.id}-fill`)}
            stroke={hasStroke ? svgPaintAttr(el.stroke, `${el.id}-stroke`) : 'none'}
            strokeWidth={sw}
            strokeLinejoin="miter"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </div>
    )
  }

  if (el.type === 'image') {
    const fill = el.fill ?? DEFAULTS.image.fill
    return (
      <div
        className={`wire-el wire-el--image${selected ? ' is-selected' : ''}`}
        style={{
          ...style,
          background: el.fillImage ? undefined : cssBackgroundPaint(fill),
          ...fillImageStyle(el.fillImage),
          borderRadius: el.cornerRadius,
          overflow: 'hidden',
        }}
        data-id={el.id}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
      >
        {!el.fillImage && <ImagePlaceholder stroke={el.stroke} strokeWidth={el.strokeWidth} />}
      </div>
    )
  }

  if (el.type === 'path') {
    const sw = el.strokeWidth || 0
    const hasStroke = sw > 0 && isVisiblePaint(el.stroke)
    const fill =
      el.pathClosed && isVisiblePaint(el.fill)
        ? svgPaintAttr(el.fill, `${el.id}-fill`)
        : 'none'
    const d = pathVerticesToD(el.pathVertices || [], Boolean(el.pathClosed))
    return (
      <div
        className={`wire-el wire-el--path${selected ? ' is-selected' : ''}`}
        style={style}
        data-id={el.id}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
      >
        <svg className="el-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
          <SvgPaintDefs idPrefix={el.id} fill={el.fill} stroke={el.stroke} />
          {d ? (
            <path
              d={d}
              fill={fill}
              stroke={hasStroke ? svgPaintAttr(el.stroke, `${el.id}-stroke`) : 'none'}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </div>
    )
  }

  // rect
  const sw = el.strokeWidth || 0
  const hasStroke = sw > 0 && isVisiblePaint(el.stroke)
  if (hasStroke && isGradient(el.stroke)) {
    const r = el.cornerRadius || 0
    const rx = Math.min(r, el.w / 2)
    const ry = Math.min(r, el.h / 2)
    return (
      <div
        className={`wire-el wire-el--rect${selected ? ' is-selected' : ''}`}
        style={style}
        data-id={el.id}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
      >
        {el.fillImage ? (
          <div
            className="wire-el-fill-image"
            style={{
              ...fillImageStyle(el.fillImage),
              borderRadius: r,
            }}
            aria-hidden
          />
        ) : null}
        <svg className="el-svg" width="100%" height="100%">
          <SvgPaintDefs idPrefix={el.id} fill={el.fill} stroke={el.stroke} />
          <rect
            width={el.w}
            height={el.h}
            rx={rx}
            ry={ry}
            fill={el.fillImage ? 'none' : svgPaintAttr(el.fill, `${el.id}-fill`)}
            stroke={svgPaintAttr(el.stroke, `${el.id}-stroke`)}
            strokeWidth={sw}
          />
        </svg>
      </div>
    )
  }
  return (
    <div
      className={`wire-el wire-el--rect${selected ? ' is-selected' : ''}`}
      style={{
        ...style,
        ...(hasStroke ? centeredStrokeStyle(sw, toSolidCssColor(el.stroke)) : null),
        background: el.fillImage ? undefined : cssBackgroundPaint(el.fill),
        ...fillImageStyle(el.fillImage),
        borderRadius: el.cornerRadius,
        overflow: 'hidden',
      }}
      data-id={el.id}
      onPointerDown={onPointerDown ? (e) => onPointerDown(e, el.id) : undefined}
    />
  )
}

// Memoized: during a drag only the moved elements get new objects, so the rest skip rendering.
export default memo(WireElement)

const HANDLES: ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

const CORNER_HANDLES: CornerHandle[] = ['nw', 'ne', 'se', 'sw']

/** Min inset so radius handles stay grabable when cornerRadius is 0. */
const RADIUS_HANDLE_MIN_INSET = 12
/** Offset of rotate hit targets outside each corner (screen-ish via 1/zoom scale). */
const ROTATE_HANDLE_OFFSET = 18

type SelectionOverlayProps = {
  bounds: Rect
  zoom: number
  onHandleDown: (e: ReactPointerEvent, handle: ResizeHandle) => void
  /** Show interior corner-radius handles (single rectangle). */
  cornerRadius?: number
  showCornerRadius?: boolean
  onCornerRadiusDown?: (e: ReactPointerEvent, corner: CornerHandle) => void
  /** Rotate overlay with the selected element (degrees). */
  rotation?: number
  /** Show rotate targets outside each resize handle (single selection). */
  showRotateHandles?: boolean
  onRotateDown?: (e: ReactPointerEvent, handle: ResizeHandle) => void
  /** Makes the box interior grabbable (multi-selection drag). */
  onBodyDown?: (e: ReactPointerEvent) => void
}

export function SelectionOverlay({
  bounds,
  zoom,
  onHandleDown,
  cornerRadius = 0,
  showCornerRadius = false,
  onCornerRadiusDown,
  rotation = 0,
  showRotateHandles = false,
  onRotateDown,
  onBodyDown,
}: SelectionOverlayProps) {
  if (!bounds) return null
  const maxR = Math.max(0, Math.min(bounds.w, bounds.h) / 2)
  const inset = Math.min(maxR, Math.max(cornerRadius || 0, RADIUS_HANDLE_MIN_INSET))
  const rotOff = ROTATE_HANDLE_OFFSET
  const midX = bounds.w / 2
  const midY = bounds.h / 2

  const cornerPos: Record<CornerHandle, { left: number; top: number }> = {
    nw: { left: inset, top: inset },
    ne: { left: bounds.w - inset, top: inset },
    se: { left: bounds.w - inset, top: bounds.h - inset },
    sw: { left: inset, top: bounds.h - inset },
  }

  const rotatePos: Record<ResizeHandle, { left: number; top: number }> = {
    nw: { left: -rotOff, top: -rotOff },
    n: { left: midX, top: -rotOff },
    ne: { left: bounds.w + rotOff, top: -rotOff },
    e: { left: bounds.w + rotOff, top: midY },
    se: { left: bounds.w + rotOff, top: bounds.h + rotOff },
    s: { left: midX, top: bounds.h + rotOff },
    sw: { left: -rotOff, top: bounds.h + rotOff },
    w: { left: -rotOff, top: midY },
  }

  return (
    <div
      className="selection-overlay"
      style={{
        left: bounds.x,
        top: bounds.y,
        width: bounds.w,
        height: bounds.h,
        transform: rotation ? `rotate(${rotation}deg)` : undefined,
        transformOrigin: 'center center',
      }}
    >
      {onBodyDown && <div className="selection-overlay-body" onPointerDown={onBodyDown} />}
      {HANDLES.map((h) => (
        <div
          key={h}
          className={`resize-handle resize-handle--${h}`}
          style={{
            transform: `scale(${1 / zoom})`,
            cursor: resizeCursorForHandle(h, rotation),
          }}
          onPointerDown={(e) => onHandleDown(e, h)}
        />
      ))}
      {showRotateHandles &&
        onRotateDown &&
        HANDLES.map((h) => (
          <div
            key={`rot-${h}`}
            className={`rotate-handle rotate-handle--${h}`}
            style={{
              left: rotatePos[h].left,
              top: rotatePos[h].top,
              transform: `translate(-50%, -50%) scale(${1 / zoom})`,
              cursor: rotateCursorForHandle(h, rotation),
            }}
            onPointerDown={(e) => onRotateDown(e, h)}
          />
        ))}
      {showCornerRadius &&
        onCornerRadiusDown &&
        CORNER_HANDLES.map((corner) => (
          <div
            key={`r-${corner}`}
            className={`radius-handle radius-handle--${corner}`}
            style={{
              left: cornerPos[corner].left,
              top: cornerPos[corner].top,
              transform: `translate(-50%, -50%) scale(${1 / zoom})`,
            }}
            onPointerDown={(e) => onCornerRadiusDown(e, corner)}
          />
        ))}
    </div>
  )
}
