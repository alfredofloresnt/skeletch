// No DOM and explicit .ts extensions: mcp/server.ts imports this module to serve get_guide
// without a Skeletch tab attached.
import { COMPOSED_TYPES, FRAME_PRESETS, WIREFRAME_VERSION } from './constants.ts'
import { DEFAULT_FONT_FAMILY, FONT_CATALOG, FONT_CATEGORIES, type FontEntry } from './fontCatalog.ts'

export type AgentPromptMode = 'create' | 'clone'

const PRESET_LIST = FRAME_PRESETS.map(
  (p) => `"${p.id}" (${p.width}×${p.height})`,
).join(', ')

const WIDGET_KINDS = COMPOSED_TYPES.map((c) => c.type).join(', ')

const GROUP_KINDS = [...COMPOSED_TYPES.map((c) => `"${c.type}"`), '"group"'].join(', ')

/** "100–900" for a run of every 100, otherwise the list. */
function weightLabel(weights: number[]): string {
  const run = weights.every((w, i) => i === 0 || w - weights[i - 1] === 100)
  return run && weights.length > 2 ? `${weights[0]}–${weights.at(-1)}` : weights.join('/')
}

function fontLabel(font: FontEntry): string {
  if (font.source === 'system') return `${font.family} (system)`
  return `${font.family} ${weightLabel(font.weights)}${font.italics ? ' i' : ''}`
}

/** One line per category: "Sans serif: Inter 100–900 i, …" (i = italics available). */
export function fontCatalogText(): string {
  return FONT_CATEGORIES.map(
    (c) => `- ${c.label}: ${FONT_CATALOG.filter((f) => f.category === c.id).map(fontLabel).join(', ')}`,
  ).join('\n')
}

const SCHEMA = `\`\`\`ts
// Root document — save as <name>.wireframe (plain JSON, UTF-8)
interface WireframeDocument {
  format: "wireframe"              // literal
  version: ${WIREFRAME_VERSION}                       // literal
  savedAt?: string                 // ISO date
  artboards: Artboard[]            // at least one
  activeArtboardId: string         // id of one artboard
  snapOn: boolean                  // 8px grid snapping in the editor
  elements: WireElement[]
  variables?: DesignVariable[]
  components?: CustomComponentDef[]
}

interface Artboard {
  id: string                       // unique, e.g. "ab_home"
  name: string
  x: number; y: number             // world position; place boards side by side with an 80px gap
  width: number; height: number    // 100..4000
  presetId: string                 // ${PRESET_LIST} or "custom"
}

type AtomicType = "rect" | "circle" | "triangle" | "line" | "text" | "image" | "path"

interface WireElement {
  id: string                       // unique across the document
  type: AtomicType
  artboardId: string               // must match an Artboard.id
  name?: string                    // layer name
  x: number; y: number             // top-left, relative to the artboard origin
  w: number; h: number             // size in px (see "line" below)
  z: number                        // stacking order; unique, higher = on top
  rotation?: number                // degrees, clockwise, around the box center
  fill?: Paint                     // shape fill; for "text" it is the text color
  fillImage?: string | null        // only "data:image/..." URLs (cover fit); otherwise null
  stroke?: Paint
  strokeWidth?: number             // px, 0 = no stroke
  opacity?: number                 // 0..1
  cornerRadius?: number            // rect / image only
  shadows?: Shadow[]               // drop shadows following the visible shape; omit for none
  text?: string                    // "text" only; "\\n" for line breaks
  fontSize?: number                // "text" only, px
  textAlign?: "left" | "middle" | "right"
  verticalAlign?: "top" | "middle" | "bottom"
  fontFamily?: string              // "text" only; default "${DEFAULT_FONT_FAMILY}" (see Fonts)
  fontWeight?: number              // 100..900, default 400
  italic?: boolean
  underline?: boolean
  lineHeight?: number              // multiple of fontSize, 0.5..5, default 1.2
  letterSpacing?: number           // px added after each character, default 0
  pathClosed?: boolean             // "path" only
  pathVertices?: PathVertex[]      // "path" only, coordinates normalized 0..100 inside the box
  groupId?: string | null          // elements sharing a groupId move/select together
  groupName?: string               // shown in the layers panel
  groupKind?: string               // ${GROUP_KINDS}
  fillVar?: string | null          // DesignVariable id (color) bound to fill
  fontSizeVar?: string | null      // DesignVariable id (number) bound to fontSize
  cornerRadiusVar?: string | null  // DesignVariable id (number) bound to cornerRadius
  locked?: boolean                 // the user cannot move or resize it until unlocked
}

// Paint: "#rrggbb" | "transparent"
//   | "linear-gradient(<deg>deg, <color> <0-100>%, <color> <0-100>%)"  (exactly 2 stops, 0deg = up)
//   | "radial-gradient(circle, <color> <0-100>%, <color> <0-100>%)"    (exactly 2 stops)
type Paint = string

interface Shadow {
  x: number; y: number             // offset in px (artboard space, ignores rotation)
  blur: number                     // blur radius px, >= 0
  color: string                    // "#rrggbb"
  opacity: number                  // 0..1
}

interface PathVertex {
  x: number; y: number             // anchor, 0..100 in the element box
  in?: { x: number; y: number }    // incoming Bézier handle, offset relative to the anchor
  out?: { x: number; y: number }   // outgoing Bézier handle, offset relative to the anchor
}

interface DesignVariable {
  id: string
  name: string                     // no leading "$"
  type: "color" | "number"
  value: string | number           // "#rrggbb" for color
}

interface CustomComponentDef {     // reusable component library
  id: string
  name: string
  // WireElement fields without id/z/artboardId/group*/…Var/locked; x/y relative to the component's top-left
  parts: Omit<WireElement, "id" | "z" | "artboardId" | "groupId" | "groupName" | "groupKind"
    | "fillVar" | "fontSizeVar" | "cornerRadiusVar" | "locked">[]
}
\`\`\``

const FONTS = `## Fonts
fontFamily takes any family below (weights it ships; "i" = italics). Any other Google Fonts family name is loaded on a best-effort basis. Without fontFamily, text uses ${DEFAULT_FONT_FAMILY}.
${fontCatalogText()}`

const RULES = `## Rules
- Output ONE valid JSON object that matches the schema. No comments, no trailing commas, no markdown around it when writing the file.
- Only the listed fields exist; unknown fields are dropped and invalid colors become "#1a1a1a".
- Colors are lowercase 6-digit hex ("#1f6feb") or "transparent". No rgb(), hsl(), or color names.
- Coordinates are artboard-local pixels. Keep every element inside its artboard.
- "z" must be unique; draw backgrounds first (low z), then content, then text (high z).
- "rect": box; use cornerRadius for rounded corners.
- "circle": ellipse filling its box.
- "triangle": points up (top-center, bottom-right, bottom-left).
- "line": starts at (x, y) and ends at (x + w, y + h); w/h may be negative or 0. Uses stroke only.
- "text": single text block that wraps inside w and is clipped to h. Set fill to the text color, stroke "transparent", strokeWidth 0. Size the box to fit the text: height ≈ lines × fontSize × lineHeight (1.2 default); width ≈ 0.55 × fontSize per character for most sans fonts (wider for display and mono fonts).
- "image": placeholder box with an X unless fillImage is a data URL. Use it for photos, avatars, illustrations, and maps.
- "path": vector shape (icons, logos, curves). Vertices are normalized to the element box (0..100 on both axes).
- Composite widgets (buttons, inputs, cards…) are several atomic elements that share the same groupId, groupName, and groupKind.
- For repeated values (brand colors, spacing, font sizes), define variables and set both the literal value and the *Var binding, e.g. fill: "#1f6feb", fillVar: "var_primary".
- Defaults when unsure: stroke "#1a1a1a", strokeWidth 2 for shapes, opacity 1, rotation 0.`

const EXAMPLE = `## Minimal example
\`\`\`json
{
  "format": "wireframe",
  "version": ${WIREFRAME_VERSION},
  "artboards": [
    { "id": "ab_login", "name": "Login", "x": 0, "y": 0, "width": 390, "height": 844, "presetId": "phone" }
  ],
  "activeArtboardId": "ab_login",
  "snapOn": true,
  "variables": [
    { "id": "var_primary", "name": "primary", "type": "color", "value": "#1f6feb" }
  ],
  "elements": [
    { "id": "el_bg", "type": "rect", "artboardId": "ab_login", "name": "Background",
      "x": 0, "y": 0, "w": 390, "h": 844, "z": 1, "locked": true,
      "fill": "linear-gradient(180deg, #ffffff 0%, #eef2f7 100%)", "stroke": "transparent", "strokeWidth": 0, "opacity": 1 },
    { "id": "el_title", "type": "text", "artboardId": "ab_login", "name": "Title",
      "x": 24, "y": 120, "w": 342, "h": 40, "z": 2, "text": "Welcome back", "fontSize": 32,
      "fontFamily": "Inter", "fontWeight": 700, "letterSpacing": -0.5,
      "textAlign": "left", "verticalAlign": "middle", "fill": "#1a1a1a", "stroke": "transparent", "strokeWidth": 0, "opacity": 1 },
    { "id": "el_btn_bg", "type": "rect", "artboardId": "ab_login", "name": "Button · bg",
      "x": 24, "y": 720, "w": 342, "h": 52, "z": 3, "cornerRadius": 12,
      "fill": "#1f6feb", "fillVar": "var_primary", "stroke": "transparent", "strokeWidth": 0, "opacity": 1,
      "groupId": "grp_signin", "groupName": "Sign in button", "groupKind": "button" },
    { "id": "el_btn_label", "type": "text", "artboardId": "ab_login", "name": "Button · label",
      "x": 24, "y": 720, "w": 342, "h": 52, "z": 4, "text": "Sign in", "fontSize": 16, "fontFamily": "Inter", "fontWeight": 600,
      "textAlign": "middle", "verticalAlign": "middle", "fill": "#ffffff", "stroke": "transparent", "strokeWidth": 0, "opacity": 1,
      "groupId": "grp_signin", "groupName": "Sign in button", "groupKind": "button" }
  ]
}
\`\`\``

const INTRO: Record<AgentPromptMode, string> = {
  create: `You are generating a UI mockup for Skeletch, a wireframe/mockup editor. Skeletch opens portable \`.wireframe\` files (JSON).

## Task
Create a new \`.wireframe\` document for the design I describe below. Pick the artboard preset that fits the target device, use one artboard per screen, and lay elements out on an 8px grid with consistent spacing, alignment, and a clear visual hierarchy.

Design to create:
<describe the screens, content, and style here>`,
  clone: `You are generating a UI mockup for Skeletch, a wireframe/mockup editor. Skeletch opens portable \`.wireframe\` files (JSON).

## Task
Clone the reference UI I provide (screenshot, URL, or existing code) into a \`.wireframe\` document that is as faithful as possible:
- Use one artboard per screen. Match the reference dimensions (e.g. 390×844 phone, 1440×900 desktop); use "custom" when none of the presets fit.
- Measure positions and sizes from the reference and reproduce them in artboard-local pixels.
- Copy all visible text verbatim, with matching font sizes, weights, alignment, and colors; pick the closest font from the list.
- Sample exact colors as hex. Turn repeated colors and sizes into variables.
- Rebuild icons and logos as "path" elements when practical; use "image" placeholders for photos and illustrations.
- Group each widget (button, input, card, nav item…) with a shared groupId and a fitting groupKind.
- Keep the layer order: backgrounds → containers → content → text.

Reference to clone:
<attach or paste the screenshot / URL / code here>`,
}

const GUIDE = `# Skeletch live editing
You edit the document open in the user's Skeletch tab; changes show up as you make them. Each call is one undo step for the user, so wrap a sequence of edits in batch.

## Workflow
1. get_document: an outline per artboard (back-to-front layer tree; groups and elements with box [x, y, w, h]), variables, components, selection. Then get_elements for the full fields of what you will change.
2. Edit with targeted tools, several at a time in batch: one undo step, all or nothing.
3. check_layout: off-artboard elements, clipped, overlapping or low-contrast text, tiny sizes, fonts that did not load. Fix what it reports.
4. screenshot: the whole artboard to judge the composition, ids or a region to inspect details (small crops are enlarged).
5. select the result so the user sees it (reveal pans their view to it).

## Conventions
- Coordinates are artboard-local px; every box is [x, y, w, h].
- Wherever a tool takes ids, an entry is an element id or a group id (a group id stands for all its members).
- Mutations return the ids and boxes they produced plus warnings (off-artboard, clipped text, unknown font); read those instead of re-reading the document.
- Work on whole widgets with transform_elements (move, resize, change artboard), duplicate_elements (count repeats rows and grids) and arrange_elements (align, distribute) instead of recomputing each member.
- Inside a batch, refer to things you create by giving them ids yourself: add_elements element id and group.id, insert_widget id (its parts become "<id>/<part-name-slug>", e.g. "signin/label"), add_artboard id, set_variable id. duplicate_elements names copies "<id>-2", "<id>-3", … (next free number).
- update_elements on a group id restyles all members: text fields reach only its text, but fill / stroke reach every member (fill is the text color on text).
- Invalid input is an error and changes nothing: unknown fields, bad paints, unknown variable or element ids.
- undo / redo affect the user's history too; use them only to revert your own last step.

## Element fields
- type: rect | circle | triangle | line | text | image | path. Omitted fields get per-type defaults (shapes: stroke "#1a1a1a" 2px, fill transparent; text: fill "#1a1a1a", fontSize 16, textAlign "left", verticalAlign "top", no stroke).
- name; x, y, w, h (w/h > 0 except for lines); z (higher is on top; new elements stack on top); rotation (degrees, clockwise).
- fill / stroke paint: "#rrggbb" (#rgb and rgb(r, g, b) are accepted and normalized), "transparent", "linear-gradient(<deg>deg, #hex <0-100>%, #hex <0-100>%)" (0deg = up) or "radial-gradient(circle, #hex <0-100>%, #hex <0-100>%)", exactly two stops. No alpha colors: use opacity (0..1).
- strokeWidth (0 = none); cornerRadius (rect, image); shadows [{ x, y, blur, color "#rrggbb", opacity }]; fillImage "data:image/…" (cover fit) or null.
- line: from (x, y) to (x + w, y + h); w or h may be 0 or negative; stroke only. triangle points up. circle fills its box. image is a placeholder box with an X unless fillImage is set.
- path: pathClosed, pathVertices [{ x, y, in?, out? }] normalized 0..100 inside the box; in/out are Bézier handle offsets from the anchor.
- groupId / groupName / groupKind (a widget kind or "group"): elements sharing a groupId move and select together.
- fillVar / fontSizeVar / cornerRadiusVar bind a variable (the literal follows it); setting the literal clears the binding.
- locked: the user cannot move or resize it in the editor.

## Text
- A text element is one block: fill is its color; it wraps inside w and is clipped to h.
- text, fontSize, textAlign left | middle | right, verticalAlign top | middle | bottom, fontFamily, fontWeight 100–900 (snaps to the nearest weight the font ships), italic, underline, lineHeight (× fontSize, default 1.2), letterSpacing (px, default 0).
- Sizing: add_elements gives a text element without w and h a box that hugs its text; with only w it wraps and gets the measured height. autoSize: "both" | "height" refits a text box once (add_elements, update_elements); the anchor follows textAlign / verticalAlign. measure_text sizes text before you place it.

## Fonts
Families (weights shipped; "i" = italics). Any other Google Fonts family name is loaded on a best-effort basis; check_layout reports fonts that did not load. Default: ${DEFAULT_FONT_FAMILY}.
${fontCatalogText()}

## Widgets
insert_widget kinds: ${WIDGET_KINDS}, plus custom components by id or name. list_widgets gives each widget's size and part names with their default texts. Pass w / h to stretch the parts (font sizes stay), text to relabel ("Sign in" for a widget with one text part, or { "Part name": "text" }), anchor "top-left" to place by the top-left corner instead of the center. create_component turns elements into a reusable component.

## Layout
- Keep every element inside its artboard; artboards: ${PRESET_LIST} or custom.
- Lay out on an 8px grid with consistent spacing and alignment; backgrounds first, then content, then text.
- Group each widget and give groups and layers meaningful names; turn repeated colors and sizes into variables (set_variable).`

/** The live-editing guide served by the MCP server's get_guide. */
export function buildAgentGuide(): string {
  return GUIDE
}

export function buildAgentPrompt(mode: AgentPromptMode): string {
  return [
    INTRO[mode],
    '## .wireframe schema',
    SCHEMA,
    RULES,
    FONTS,
    EXAMPLE,
    '## Output\nReturn only the complete `.wireframe` JSON (or write it to a `.wireframe` file). I will load it in Skeletch with Open.',
  ].join('\n\n')
}
