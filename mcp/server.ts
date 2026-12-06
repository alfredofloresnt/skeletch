#!/usr/bin/env node
/**
 * Skeletch MCP server — lets an agent read and edit the document open in a Skeletch tab.
 *
 * The agent talks MCP over stdio. The browser tab connects to a WebSocket on
 * 127.0.0.1:<port> (src/lib/agentBridge.ts) and runs each relayed command against
 * its live state, so every change shows up immediately and can be undone with ⌘Z.
 *
 * Run: node mcp/server.ts   (port: SKELETCH_MCP_PORT, default 7331)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { IncomingMessage } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'

const PORT = Number(process.env.SKELETCH_MCP_PORT) || 7331
const COMMAND_TIMEOUT_MS = 20_000
const LISTEN_RETRY_MS = 3_000

/** Pages allowed to attach as the editor: local dev servers and the deployed app. */
const ALLOWED_ORIGINS = [
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/,
  /^https:\/\/alfredofloresnt\.github\.io$/,
  ...(process.env.SKELETCH_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => new RegExp(`^${escapeRegExp(o)}$`)),
]

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function log(message: string) {
  // stdout carries the MCP protocol; diagnostics go to stderr.
  process.stderr.write(`[skeletch-mcp] ${message}\n`)
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

type Editor = { socket: WebSocket; url: string; connectedAt: number }

class EditorBridge {
  private editors: Editor[] = []
  private pending = new Map<number, Pending>()
  private nextId = 1
  private listening = false

  start() {
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: PORT,
      verifyClient: ({ origin }: { origin: string }) =>
        ALLOWED_ORIGINS.some((re) => re.test(origin || '')),
    })
    wss.on('listening', () => {
      this.listening = true
      log(`waiting for Skeletch on ws://127.0.0.1:${PORT}`)
    })
    wss.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        // Another agent session owns the port; take over when it exits.
        log(`port ${PORT} is busy, retrying in ${LISTEN_RETRY_MS / 1000}s`)
        wss.close()
        setTimeout(() => this.start(), LISTEN_RETRY_MS).unref()
        return
      }
      log(`websocket error: ${err.message}`)
    })
    wss.on('connection', (socket: WebSocket, req: IncomingMessage) => this.attach(socket, req))
  }

  private attach(socket: WebSocket, req: IncomingMessage) {
    const editor: Editor = { socket, url: req.headers.origin || '', connectedAt: Date.now() }
    this.editors.push(editor)
    log(`editor connected (${editor.url})`)

    socket.on('message', (data) => {
      let msg: { id?: number; result?: unknown; error?: string; type?: string; url?: string }
      try {
        msg = JSON.parse(String(data))
      } catch {
        return
      }
      if (msg.type === 'hello') {
        if (msg.url) editor.url = msg.url
        return
      }
      if (typeof msg.id !== 'number') return
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error))
      else entry.resolve(msg.result)
    })

    socket.on('close', () => {
      this.editors = this.editors.filter((e) => e !== editor)
      log(`editor disconnected (${editor.url})`)
    })
  }

  /** The most recently connected tab receives commands. */
  private active(): Editor | undefined {
    return this.editors.filter((e) => e.socket.readyState === WebSocket.OPEN).at(-1)
  }

  status() {
    const editor = this.active()
    return {
      listening: this.listening,
      port: PORT,
      connected: Boolean(editor),
      editorUrl: editor?.url ?? null,
      openTabs: this.editors.length,
    }
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.listening) {
      return Promise.reject(
        new Error(
          `The bridge port ${PORT} is held by another Skeletch MCP server (another agent session). ` +
            'Close that session or set SKELETCH_MCP_PORT and open Skeletch with ?agentPort=<port>.',
        ),
      )
    }
    const editor = this.active()
    if (!editor) {
      return Promise.reject(
        new Error(
          'No Skeletch editor is connected. Open the app (npm run dev → http://localhost:5173/skeletch/) ' +
            'and, on the deployed site, choose "Connect live agent (MCP)" in the Agent prompt menu.',
        ),
      )
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Skeletch did not answer "${method}" within ${COMMAND_TIMEOUT_MS / 1000}s`))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      editor.socket.send(JSON.stringify({ id, method, params }))
    })
  }
}

const bridge = new EditorBridge()

// ---- Schemas ---------------------------------------------------------------

const paint = z
  .string()
  .describe(
    '"#rrggbb", "transparent", "linear-gradient(<deg>deg, <color> <0-100>%, <color> <0-100>%)" ' +
      'or "radial-gradient(circle, <color> <0-100>%, <color> <0-100>%)"',
  )

const pathVertex = z.object({
  x: z.number(),
  y: z.number(),
  in: z.object({ x: z.number(), y: z.number() }).optional(),
  out: z.object({ x: z.number(), y: z.number() }).optional(),
})

const shadow = z.object({
  x: z.number(),
  y: z.number(),
  blur: z.number(),
  color: z.string().describe('"#rrggbb"'),
  opacity: z.number().min(0).max(1),
})

const elementFields = {
  name: z.string().optional().describe('Layer name'),
  x: z.number().optional().describe('Left, artboard-local px'),
  y: z.number().optional().describe('Top, artboard-local px'),
  w: z.number().optional(),
  h: z.number().optional(),
  z: z.number().optional().describe('Stacking order, higher = on top'),
  rotation: z.number().optional().describe('Degrees, clockwise'),
  fill: paint.optional().describe('Shape fill; text color for "text"'),
  fillImage: z.string().nullable().optional().describe('"data:image/..." URL, cover fit'),
  stroke: paint.optional(),
  strokeWidth: z.number().optional(),
  opacity: z.number().min(0).max(1).optional(),
  cornerRadius: z.number().optional(),
  shadows: z.array(shadow).optional(),
  text: z.string().optional(),
  fontSize: z.number().optional(),
  textAlign: z.enum(['left', 'middle', 'right']).optional(),
  verticalAlign: z.enum(['top', 'middle', 'bottom']).optional(),
  pathClosed: z.boolean().optional(),
  pathVertices: z.array(pathVertex).optional().describe('Normalized 0..100 inside the box'),
  groupId: z.string().nullable().optional(),
  groupName: z.string().optional(),
  groupKind: z.string().optional(),
  fillVar: z.string().nullable().optional().describe('Color variable id bound to fill'),
  fontSizeVar: z.string().nullable().optional().describe('Number variable id bound to fontSize'),
  cornerRadiusVar: z.string().nullable().optional().describe('Number variable id bound to cornerRadius'),
  locked: z.boolean().optional(),
}

const elementType = z.enum(['rect', 'circle', 'triangle', 'line', 'text', 'image', 'path'])

const ids = z.array(z.string()).min(1)

// ---- Server ----------------------------------------------------------------

const server = new McpServer(
  { name: 'skeletch', version: '1.0.0' },
  {
    instructions:
      'Edits the wireframe open in the user\'s Skeletch browser tab, live. Start with get_guide ' +
      '(schema and layout rules) and get_document, check your work with screenshot, and prefer ' +
      'add_elements / update_elements for targeted edits over replace_document.',
  },
)

type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }

async function relay(method: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
  try {
    const result = await bridge.call(method, params)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (err) {
    return { content: [{ type: 'text', text: (err as Error).message }], isError: true }
  }
}

server.registerTool(
  'get_status',
  {
    title: 'Bridge status',
    description: 'Whether a Skeletch editor tab is connected to this server.',
    annotations: { readOnlyHint: true },
  },
  async () => ({ content: [{ type: 'text', text: JSON.stringify(bridge.status(), null, 2) }] }),
)

server.registerTool(
  'get_guide',
  {
    title: 'Schema and rules',
    description:
      'The .wireframe element schema, paint syntax, and layout rules. Read it before creating elements.',
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const { guide } = (await bridge.call('get_guide')) as { guide: string }
      return { content: [{ type: 'text', text: guide }] }
    } catch (err) {
      return { content: [{ type: 'text', text: (err as Error).message }], isError: true }
    }
  },
)

server.registerTool(
  'get_document',
  {
    title: 'Read document',
    description:
      'The live document: artboards, elements, variables, custom components, active artboard and selection. ' +
      'Image fills are summarized unless includeImages is true.',
    inputSchema: {
      artboardId: z.string().optional().describe('Only return elements on this artboard'),
      includeImages: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true },
  },
  async (args) => relay('get_document', args),
)

server.registerTool(
  'get_selection',
  {
    title: 'Read selection',
    description: 'The elements the user currently has selected in the editor.',
    annotations: { readOnlyHint: true },
  },
  async () => relay('get_selection'),
)

server.registerTool(
  'screenshot',
  {
    title: 'Screenshot artboard',
    description: 'Render an artboard to PNG (the same renderer as Export). Defaults to the active artboard.',
    inputSchema: { artboardId: z.string().optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ artboardId }) => {
    try {
      const shot = (await bridge.call('screenshot', { artboardId })) as {
        artboardId: string
        width: number
        height: number
        image: string
        mimeType: string
      }
      return {
        content: [
          { type: 'image', data: shot.image, mimeType: shot.mimeType },
          { type: 'text', text: `Artboard ${shot.artboardId} (${shot.width}×${shot.height})` },
        ],
      }
    } catch (err) {
      return { content: [{ type: 'text', text: (err as Error).message }], isError: true }
    }
  },
)

server.registerTool(
  'add_elements',
  {
    title: 'Add elements',
    description:
      'Create atomic elements on an artboard (active artboard if omitted). Omitted fields get per-type defaults; ' +
      'ids and z are assigned unless given (z stacks in array order on top of existing elements). ' +
      'Pass group to make them one widget. Returns the new ids.',
    inputSchema: {
      artboardId: z.string().optional(),
      elements: z
        .array(z.object({ type: elementType, id: z.string().optional(), ...elementFields }))
        .min(1),
      group: z
        .object({
          name: z.string().optional(),
          kind: z.string().optional().describe('e.g. "button", "card", "input", or "group"'),
        })
        .optional(),
    },
  },
  async (args) => relay('add_elements', args),
)

server.registerTool(
  'insert_widget',
  {
    title: 'Insert widget',
    description:
      'Insert a built-in composed widget (image, input, search, button, checkbox, switch, slider, dropdown, ' +
      'card, slideshow, grid) or a custom component (by id or name), centered on (x, y).',
    inputSchema: {
      kind: z.string(),
      artboardId: z.string().optional(),
      x: z.number().optional().describe('Center x, artboard-local; defaults to artboard center'),
      y: z.number().optional().describe('Center y, artboard-local; defaults to artboard center'),
      name: z.string().optional().describe('Group name'),
    },
  },
  async (args) => relay('insert_widget', args),
)

server.registerTool(
  'update_elements',
  {
    title: 'Update elements',
    description:
      'Patch elements by id; only the fields you pass change. Set artboardId to move an element to another ' +
      'artboard. Setting a literal fill / fontSize / cornerRadius clears its variable binding unless you also pass it.',
    inputSchema: {
      updates: z
        .array(
          z.object({
            id: z.string(),
            type: elementType.optional(),
            artboardId: z.string().optional(),
            ...elementFields,
          }),
        )
        .min(1),
    },
  },
  async (args) => relay('update_elements', args),
)

server.registerTool(
  'delete_elements',
  {
    title: 'Delete elements',
    description: 'Delete elements by id.',
    inputSchema: { ids },
    annotations: { destructiveHint: true },
  },
  async (args) => relay('delete_elements', args),
)

server.registerTool(
  'group_elements',
  {
    title: 'Group elements',
    description: 'Group elements (and whole groups they belong to) on one artboard.',
    inputSchema: { ids, name: z.string().optional(), kind: z.string().optional() },
  },
  async (args) => relay('group_elements', args),
)

server.registerTool(
  'ungroup',
  {
    title: 'Ungroup',
    description: 'Dissolve a group; its elements stay in place.',
    inputSchema: { groupId: z.string() },
  },
  async (args) => relay('ungroup', args),
)

server.registerTool(
  'reorder_elements',
  {
    title: 'Reorder layers',
    description: 'Change stacking order within each element\'s artboard.',
    inputSchema: { ids, action: z.enum(['front', 'back', 'forward', 'backward']) },
  },
  async (args) => relay('reorder_elements', args),
)

server.registerTool(
  'add_artboard',
  {
    title: 'Add artboard',
    description:
      'Add an artboard from a preset (phone 390×844, tablet 768×1024, desktop 1440×900) or a custom size. ' +
      'Placed right of the existing boards unless x/y are given.',
    inputSchema: {
      name: z.string().optional(),
      presetId: z.enum(['phone', 'tablet', 'desktop', 'custom']).optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      id: z.string().optional(),
    },
  },
  async (args) => relay('add_artboard', args),
)

server.registerTool(
  'update_artboard',
  {
    title: 'Update artboard',
    description: 'Rename, resize (preset or width/height), or move an artboard.',
    inputSchema: {
      id: z.string(),
      name: z.string().optional(),
      presetId: z.enum(['phone', 'tablet', 'desktop']).optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
    },
  },
  async (args) => relay('update_artboard', args),
)

server.registerTool(
  'delete_artboard',
  {
    title: 'Delete artboard',
    description: 'Delete an artboard and every element on it.',
    inputSchema: { id: z.string() },
    annotations: { destructiveHint: true },
  },
  async (args) => relay('delete_artboard', args),
)

server.registerTool(
  'set_variable',
  {
    title: 'Set variable',
    description:
      'Create a design variable, or update one by id (bound elements follow the new value). ' +
      'type and name are required when creating.',
    inputSchema: {
      id: z.string().optional(),
      name: z.string().optional(),
      type: z.enum(['color', 'number']).optional(),
      value: z.union([z.string(), z.number()]).describe('"#rrggbb" for colors'),
    },
  },
  async (args) => relay('set_variable', args),
)

server.registerTool(
  'delete_variable',
  {
    title: 'Delete variable',
    description: 'Delete a variable; bound elements keep their current values.',
    inputSchema: { id: z.string() },
    annotations: { destructiveHint: true },
  },
  async (args) => relay('delete_variable', args),
)

server.registerTool(
  'select',
  {
    title: 'Select in editor',
    description: 'Select elements in the editor to point the user at them (empty ids clears). Not an undo step.',
    inputSchema: { ids: z.array(z.string()), artboardId: z.string().optional() },
  },
  async (args) => relay('select', args),
)

server.registerTool(
  'replace_document',
  {
    title: 'Replace document',
    description:
      'Replace the whole document with a .wireframe JSON object (see get_guide). The user can undo it.',
    inputSchema: { document: z.record(z.string(), z.unknown()) },
    annotations: { destructiveHint: true },
  },
  async (args) => relay('replace_document', args),
)

server.registerTool(
  'undo',
  {
    title: 'Undo',
    description: 'Undo the last change in the editor (yours or the user\'s).',
    annotations: { destructiveHint: true },
  },
  async () => relay('undo'),
)

bridge.start()
await server.connect(new StdioServerTransport())
