#!/usr/bin/env node
/**
 * Skeletch MCP server — lets an agent read and edit the document open in a Skeletch tab.
 *
 * The agent talks MCP over stdio. The browser tab connects to a WebSocket on
 * 127.0.0.1:<port> (src/lib/agentBridge.ts) and runs each relayed command against
 * its live state, so every change shows up immediately and can be undone with ⌘Z.
 *
 * Every agent session starts its own server, but only one can own the port. The
 * owner serves the tabs; every other server joins it as a peer on ws://…/peer and
 * forwards its calls there. Peers speak the tab's protocol in reverse: they send
 * { id, method, params } and get { id, result } or { id, error } back, so methods the
 * browser adds later relay without the owner knowing them. When the owner exits, the
 * peers race for the port and the tabs reconnect to the winner on their own.
 *
 * Run: node mcp/server.ts   (port: SKELETCH_MCP_PORT, default 7331)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { z } from 'zod'
import { buildAgentGuide } from '../src/lib/agentPrompt.ts'
import { AGENT_PROTOCOL } from '../src/lib/constants.ts'

// ---- Config ----------------------------------------------------------------

const VERSION = '1.2.0'
const DEFAULT_PORT = 7331
const PORT = Number(process.env.SKELETCH_MCP_PORT) || DEFAULT_PORT
const PEER_PATH = '/peer'
/** Generous: a batch may wait for several web fonts to load before it can measure text. */
const COMMAND_TIMEOUT_MS = 30_000
/** A reload, hot reload or port takeover leaves no tab attached for a few seconds. */
const EDITOR_WAIT_MS = 8_000
const LISTEN_RETRY_MS = 3_000
const PEER_HANDSHAKE_MS = 3_000
/** Covers the owner's own wait for a tab plus the command, so the owner's error arrives first. */
const PEER_TIMEOUT_MS = EDITOR_WAIT_MS + COMMAND_TIMEOUT_MS + 2_000
const APP_URL = `http://localhost:5173/skeletch/${PORT === DEFAULT_PORT ? '' : `?agentPort=${PORT}`}`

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

// ---- Utilities -------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function log(message: string) {
  // stdout carries the MCP protocol; diagnostics go to stderr.
  process.stderr.write(`[skeletch-mcp ${process.pid}] ${message}\n`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function jitter(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min))
}

function parseMessage(data: RawData): Record<string, unknown> | null {
  try {
    const msg: unknown = JSON.parse(String(data))
    return isRecord(msg) ? msg : null
  } catch {
    return null
  }
}

/** Browsers always send Origin on a WebSocket handshake; local Node processes do not. */
function isPeerRequest(req: IncomingMessage): boolean {
  return new URL(req.url || '/', 'http://127.0.0.1').pathname === PEER_PATH
}

/** Best effort "process 123 (node mcp/server.ts)" for whoever listens on the port. */
async function describePortHolder(): Promise<string> {
  const run = promisify(execFile)
  try {
    const { stdout } = await run('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN', '-t'], { timeout: 2_000 })
    const pid = stdout.trim().split('\n')[0]
    if (!pid) return 'another process'
    try {
      const { stdout: args } = await run('ps', ['-o', 'args=', '-p', pid], { timeout: 2_000 })
      return `process ${pid} (${args.trim()})`
    } catch {
      return `process ${pid}`
    }
  } catch {
    return 'another process'
  }
}

// ---- Request/response channel ----------------------------------------------

type Pending = {
  method: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/** One socket's calls: { id, method, params } out, { id, result } or { id, error } back. */
class Channel {
  readonly socket: WebSocket
  private pending = new Map<number, Pending>()
  private nextId = 1

  constructor(socket: WebSocket) {
    this.socket = socket
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number, timeoutMessage: string) {
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.settle(id, { error: timeoutMessage }), timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      this.socket.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) this.settle(id, { error: `Could not send "${method}": ${err.message}` })
      })
    })
  }

  /** Settles the call a response answers; false when the message is not a response. */
  receive(msg: Record<string, unknown>): boolean {
    if (typeof msg.id !== 'number' || 'method' in msg) return false
    this.settle(msg.id, msg)
    return true
  }

  /** The socket closed: fail every call still waiting on it now rather than at its timeout. */
  failAll(message: (method: string) => string) {
    for (const [id, entry] of this.pending) this.settle(id, { error: message(entry.method) })
  }

  private settle(id: number, msg: Record<string, unknown>) {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (msg.error != null) entry.reject(new Error(String(msg.error)))
    else entry.resolve(msg.result)
  }
}

// ---- Bridge ----------------------------------------------------------------

type Role = 'starting' | 'owner' | 'peer' | 'unavailable'

/** `protocol` is AGENT_PROTOCOL of the tab's code; null for tabs from before it was reported. */
type Editor = { channel: Channel; url: string; protocol: number | null }

type LocalStatus = {
  editorConnected: boolean
  editorUrl: string | null
  editorProtocol: number | null
  openTabs: number
  peers: number
}

/** Reserved bridge method a peer uses to read the owner's status; browser methods never start with $. */
const STATUS_METHOD = '$status'

class Bridge {
  role: Role = 'starting'
  private wss: WebSocketServer | null = null
  private editors: Editor[] = []
  private peers = new Set<WebSocket>()
  /** Peer role: the link to the server that owns the port. */
  private owner: Channel | null = null
  private ownerInfo: { pid?: number; version?: string } = {}
  private unavailable = { reason: '', hint: '' }
  private failedJoins = 0
  private retryTimer: NodeJS.Timeout | null = null
  private waiters = new Set<() => void>()

  start() {
    this.listen()
  }

  // -- Role changes --

  private listen() {
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: PORT,
      verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }) =>
        isPeerRequest(req) ? !origin : ALLOWED_ORIGINS.some((re) => re.test(origin || '')),
    })
    wss.once('listening', () => {
      this.wss = wss
      this.setRole('owner')
      log(`owner of ws://127.0.0.1:${PORT}, waiting for Skeletch`)
    })
    wss.on('error', (err: NodeJS.ErrnoException) => {
      if (this.wss === wss) {
        log(`websocket error: ${err.message}`)
        return
      }
      wss.close()
      if (err.code === 'EADDRINUSE') this.joinOwner()
      else this.setUnavailable(`Cannot listen on 127.0.0.1:${PORT}: ${err.message}`, portHint())
    })
    wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
      if (isPeerRequest(req)) this.attachPeer(socket)
      else this.attachEditor(socket, req)
    })
  }

  /** The port is taken: relay through whoever holds it, if it is a Skeletch server that accepts peers. */
  private joinOwner() {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}${PEER_PATH}`, { handshakeTimeout: PEER_HANDSHAKE_MS })
    const channel = new Channel(socket)
    let failure = ''

    socket.on('open', () => {
      this.owner = channel
      this.setRole('peer')
      socket.send(JSON.stringify({ type: 'hello', role: 'peer', pid: process.pid, version: VERSION }))
      log(`port ${PORT} is owned by another session; relaying through it`)
    })
    socket.on('message', (data) => {
      const msg = parseMessage(data)
      if (!msg) return
      if (msg.type === 'hello') {
        this.ownerInfo = {
          pid: typeof msg.pid === 'number' ? msg.pid : undefined,
          version: typeof msg.version === 'string' ? msg.version : undefined,
        }
        return
      }
      channel.receive(msg)
    })
    socket.on('error', (err) => {
      failure = err.message
    })
    socket.on('close', () => {
      if (this.owner === channel) {
        this.owner = null
        this.ownerInfo = {}
        channel.failAll(
          (method) =>
            `The Skeletch MCP server relaying "${method}" exited before answering; it may or may not have ` +
            'been applied (check with get_document). This server is taking over the bridge; retry in a few seconds.',
        )
        log('owner exited; trying to take over the port')
        this.setRole('starting')
        this.schedule(() => this.listen(), jitter(50, 300))
        return
      }
      const status = /Unexpected server response: (\d+)/.exec(failure)?.[1]
      if (status === '401') {
        this.setUnavailable(
          `Port ${PORT} is held by an older Skeletch MCP server that does not accept other sessions.`,
          'Close the other agent session that runs it (or quit that process), or give this session its own ' +
            `bridge: set SKELETCH_MCP_PORT=<free port> for this server and open Skeletch with ?agentPort=<that port>. ` +
            `This server retries every ${LISTEN_RETRY_MS / 1000}s and takes over once the port is free.`,
        )
      } else if (status || ++this.failedJoins > 3) {
        this.setUnavailable(`Port ${PORT} is held by something that is not a Skeletch MCP server (${failure}).`, portHint())
      } else {
        // The owner exited between our listen and connect: race for the port again.
        this.schedule(() => this.listen(), jitter(100, 500))
      }
    })
  }

  private setUnavailable(reason: string, hint: string) {
    if (reason !== this.unavailable.reason) log(reason)
    this.unavailable = { reason, hint }
    this.setRole('unavailable')
    this.schedule(() => this.listen(), LISTEN_RETRY_MS)
  }

  private setRole(role: Role) {
    this.role = role
    if (role === 'owner' || role === 'peer') {
      this.failedJoins = 0
      this.unavailable = { reason: '', hint: '' }
    }
    this.notify()
  }

  private schedule(fn: () => void, ms: number) {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(fn, ms)
  }

  // -- Owner: tabs and peers --

  private attachEditor(socket: WebSocket, req: IncomingMessage) {
    const editor: Editor = { channel: new Channel(socket), url: req.headers.origin || '', protocol: null }
    this.editors.push(editor)
    log(`editor connected (${editor.url})`)

    socket.on('message', (data) => {
      const msg = parseMessage(data)
      if (!msg) return
      if (msg.type === 'hello') {
        if (typeof msg.url === 'string') editor.url = msg.url
        if (typeof msg.protocol === 'number') editor.protocol = msg.protocol
        return
      }
      editor.channel.receive(msg)
    })
    socket.on('close', () => {
      this.editors = this.editors.filter((e) => e !== editor)
      editor.channel.failAll(
        (method) =>
          `The Skeletch tab closed or reloaded before answering "${method}"; it may or may not have been ` +
          'applied (check with get_document).',
      )
      log(`editor disconnected (${editor.url})`)
      this.notify()
    })
    this.notify()
  }

  private attachPeer(socket: WebSocket) {
    this.peers.add(socket)
    log(`peer session connected (${this.peers.size} attached)`)
    socket.send(JSON.stringify({ type: 'hello', role: 'owner', pid: process.pid, version: VERSION }))

    socket.on('message', (data) => {
      const msg = parseMessage(data)
      if (!msg || typeof msg.id !== 'number' || typeof msg.method !== 'string') return
      const { id, method } = msg
      const params = isRecord(msg.params) ? msg.params : {}
      const work = method === STATUS_METHOD ? Promise.resolve(this.localStatus()) : this.callEditor(method, params)
      work.then(
        (result) => reply({ id, result }),
        (err) => reply({ id, error: errorMessage(err) }),
      )
    })
    const reply = (msg: Record<string, unknown>) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg))
    }
    socket.on('close', () => {
      this.peers.delete(socket)
      log(`peer session disconnected (${this.peers.size} attached)`)
    })
  }

  /** The most recently connected tab receives commands. */
  private active(): Editor | undefined {
    return this.editors.filter((e) => e.channel.open).at(-1)
  }

  private localStatus(): LocalStatus {
    const editor = this.active()
    return {
      editorConnected: Boolean(editor),
      editorUrl: editor?.url || null,
      editorProtocol: editor?.protocol ?? null,
      openTabs: this.editors.filter((e) => e.channel.open).length,
      peers: this.peers.size,
    }
  }

  private async callEditor(method: string, params: Record<string, unknown>, deadline = Date.now() + EDITOR_WAIT_MS) {
    await this.waitFor(() => Boolean(this.active()), deadline)
    const editor = this.active()
    if (!editor) throw new Error(`Waited ${EDITOR_WAIT_MS / 1000}s and no Skeletch tab attached. ${noEditorHint()}`)
    return editor.channel.request(
      method,
      params,
      COMMAND_TIMEOUT_MS,
      `Skeletch did not answer "${method}" within ${COMMAND_TIMEOUT_MS / 1000}s`,
    )
  }

  // -- Public API --

  /** Run a browser method, through this server's tab or through the owner. Waits briefly for a tab. */
  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    try {
      return await this.route(method, params)
    } catch (err) {
      // An older tab does not know newer commands; say so instead of leaving the agent guessing.
      const message = errorMessage(err)
      if (/^Unknown command/.test(message)) throw new Error(`${message}. ${STALE_TAB_HINT}`)
      throw err
    }
  }

  private async route(method: string, params: Record<string, unknown>): Promise<unknown> {
    const deadline = Date.now() + EDITOR_WAIT_MS
    await this.waitFor(() => this.role !== 'starting', deadline)
    if (this.role === 'owner') return this.callEditor(method, params, deadline)
    if (this.role === 'peer' && this.owner) {
      return this.owner.request(
        method,
        params,
        PEER_TIMEOUT_MS,
        `The Skeletch MCP server owning port ${PORT} did not answer "${method}" within ${PEER_TIMEOUT_MS / 1000}s`,
      )
    }
    if (this.role === 'unavailable') {
      throw new Error(`${await this.unavailableReason()} ${this.unavailable.hint}`)
    }
    throw new Error('The Skeletch bridge is still starting; retry in a moment.')
  }

  async status() {
    await this.waitFor(() => this.role !== 'starting', Date.now() + 2_000)
    const base = { role: this.role, port: PORT, version: VERSION, protocol: AGENT_PROTOCOL, pid: process.pid }
    const offline: LocalStatus = { editorConnected: false, editorUrl: null, editorProtocol: null, openTabs: 0, peers: 0 }
    const connected = (tabs: LocalStatus) => {
      if (!tabs.editorConnected) return { usable: false, ...tabs, hint: `No Skeletch tab is attached. ${noEditorHint()}` }
      // Undefined: an older owner that does not report it, so nothing is known about the tab.
      if (tabs.editorProtocol !== undefined && tabs.editorProtocol !== AGENT_PROTOCOL) {
        return {
          usable: true,
          ...tabs,
          hint: `The tab speaks protocol ${tabs.editorProtocol ?? 1}, this server ${AGENT_PROTOCOL}. ${STALE_TAB_HINT}`,
        }
      }
      return { usable: true, ...tabs }
    }

    if (this.role === 'owner') return { ...base, ...connected(this.localStatus()) }
    if (this.role === 'peer' && this.owner) {
      const owner = { ...this.ownerInfo }
      try {
        const remote = (await this.owner.request(STATUS_METHOD, {}, 3_000, 'no answer')) as LocalStatus
        return { ...base, owner, ...connected(remote) }
      } catch (err) {
        const hint = `The owning server did not report its status (${errorMessage(err)}); retry.`
        return { ...base, owner, usable: false, ...offline, hint }
      }
    }
    if (this.role === 'unavailable') {
      const reason = await this.unavailableReason()
      return { ...base, usable: false, ...offline, reason, hint: this.unavailable.hint }
    }
    return { ...base, usable: false, ...offline, hint: 'The bridge is still starting; call get_status again.' }
  }

  private async unavailableReason(): Promise<string> {
    return `${this.unavailable.reason} Holder: ${await describePortHolder()}.`
  }

  // -- Waiting --

  private notify() {
    for (const waiter of this.waiters) waiter()
  }

  private waitFor(ready: () => boolean, deadline: number): Promise<void> {
    if (ready() || Date.now() >= deadline) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.waiters.delete(check)
        resolve()
      }
      const check = () => {
        if (ready()) finish()
      }
      const timer = setTimeout(finish, deadline - Date.now())
      this.waiters.add(check)
    })
  }
}

const STALE_TAB_HINT =
  'The Skeletch tab runs older code than this MCP server: ask the user to reload the tab (or restart npm run dev).'

function noEditorHint(): string {
  return (
    `Ask the user to open the app so it connects to ws://127.0.0.1:${PORT} ` +
    `(npm run dev → ${APP_URL}); on the deployed site they choose Agent prompt → Connect live agent (MCP). ` +
    'A green dot on the Agent button means it is connected.'
  )
}

function portHint(): string {
  return (
    `Free port ${PORT}, or set SKELETCH_MCP_PORT=<free port> for this server and open Skeletch with ` +
    `?agentPort=<that port>. This server retries every ${LISTEN_RETRY_MS / 1000}s.`
  )
}

const bridge = new Bridge()

// ---- Files -----------------------------------------------------------------

/** Resolve against the server's working directory, expand ~, and require the extension. */
function resolveFile(input: string, extension: '.wireframe' | '.png'): string {
  const trimmed = input.trim()
  if (!trimmed) throw new Error('path is empty')
  const expanded = trimmed === '~' || trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(1)) : trimmed
  const file = resolve(expanded)
  if (extname(file).toLowerCase() !== extension) throw new Error(`${file}: the file name must end in ${extension}`)
  return file
}

async function writeFileCreatingDirs(file: string, data: string | Buffer) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, data)
  return (await stat(file)).size
}

function countDocument(doc: Record<string, unknown>) {
  const count = (key: string) => (Array.isArray(doc[key]) ? doc[key].length : 0)
  return {
    artboards: count('artboards'),
    elements: count('elements'),
    variables: count('variables'),
    components: count('components'),
  }
}

async function readWireframe(file: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new Error(`No file at ${file}`)
    throw new Error(`Cannot read ${file}: ${errorMessage(err)}`)
  }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${errorMessage(err)}`)
  }
  if (!isRecord(doc) || doc.format !== 'wireframe' || !Array.isArray(doc.elements)) {
    throw new Error(`${file} is not a .wireframe document (expected "format": "wireframe" and an elements array)`)
  }
  return doc
}

/** Pixel size from the IHDR chunk; the render may be scaled relative to the artboard. */
function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.toString('ascii', 12, 16) !== 'IHDR') return null
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}


// ---- Schemas ---------------------------------------------------------------

/** Objects reject unknown keys (zod strips them by default) and name the valid ones. */
function strict<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `Unknown field ${issue.keys.map((k) => `"${k}"`).join(', ')}; valid fields: ${Object.keys(shape).join(', ')}`
        : undefined,
  })
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.message} at ${issue.path.join('.')}` : issue.message))
    .join('; ')
}

const paint = z
  .string()
  .describe(
    '"#rrggbb" (#rgb and rgb(r, g, b) are normalized), "transparent", ' +
      '"linear-gradient(<deg>deg, #hex <0-100>%, #hex <0-100>%)" or "radial-gradient(circle, #hex <0-100>%, #hex <0-100>%)"',
  )

const point = strict({ x: z.number(), y: z.number() })

const pathVertex = strict({ x: z.number(), y: z.number(), in: point.optional(), out: point.optional() })

const shadow = strict({
  x: z.number(),
  y: z.number(),
  blur: z.number().min(0),
  color: z.string().describe('"#rrggbb"'),
  opacity: z.number().min(0).max(1),
})

const elementFields = {
  name: z.string().optional().describe('Layer name'),
  x: z.number().optional().describe('Left, artboard-local px'),
  y: z.number().optional().describe('Top, artboard-local px'),
  w: z.number().optional().describe('Width px; > 0 except lines. Text: omit w and h to hug the text'),
  h: z.number().optional().describe('Height px; > 0 except lines. Text: omit to get the measured height'),
  z: z.number().optional().describe('Stacking order, higher = on top'),
  rotation: z.number().optional().describe('Degrees, clockwise'),
  fill: paint.optional().describe('Shape fill; text color for "text". ' + paint.description),
  fillImage: z.string().nullable().optional().describe('"data:image/..." URL, cover fit'),
  stroke: paint.optional(),
  strokeWidth: z.number().min(0).optional(),
  opacity: z.number().min(0).max(1).optional(),
  cornerRadius: z.number().min(0).optional(),
  shadows: z.array(shadow).optional(),
  text: z.string().optional(),
  fontSize: z.number().positive().optional(),
  textAlign: z.enum(['left', 'middle', 'right']).optional(),
  verticalAlign: z.enum(['top', 'middle', 'bottom']).optional(),
  fontFamily: z.string().optional().describe('Font family, e.g. "Inter" (catalog in get_guide); default Space Grotesk'),
  fontWeight: z.number().min(100).max(900).optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  lineHeight: z.number().min(0.5).max(5).optional().describe('Multiple of fontSize, default 1.2'),
  letterSpacing: z.number().min(-50).max(200).optional().describe('px after each character, default 0'),
  pathClosed: z.boolean().optional(),
  pathVertices: z.array(pathVertex).optional().describe('Normalized 0..100 inside the box'),
  groupId: z.string().nullable().optional(),
  groupName: z.string().optional(),
  groupKind: z.string().optional(),
  fillVar: z.string().nullable().optional().describe('Color variable id bound to fill'),
  fontSizeVar: z.string().nullable().optional().describe('Number variable id bound to fontSize'),
  cornerRadiusVar: z.string().nullable().optional().describe('Number variable id bound to cornerRadius'),
  locked: z.boolean().optional(),
  autoSize: z
    .enum(['both', 'height'])
    .optional()
    .describe('Text only, one-shot: refit the box to its text ("both" = width and height, "height" = keep w and wrap)'),
}

const elementType = z.enum(['rect', 'circle', 'triangle', 'line', 'text', 'image', 'path'])

const ids = z.array(z.string()).min(1).describe('Element ids or group ids (a group id stands for all its members)')

const rect = strict({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() })

const wireframePath = z
  .string()
  .describe('Path to a .wireframe file; relative paths resolve against the server\'s working directory, ~ expands')

const pngPath = z
  .string()
  .describe('Path to a .png file; relative paths resolve against the server\'s working directory, ~ expands')

/** Every tool works on the local editor only, never the wider world. */
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const patch = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }

// ---- Server ----------------------------------------------------------------

const server = new McpServer(
  { name: 'skeletch', version: VERSION },
  {
    instructions:
      'Edits the wireframe open in the user\'s Skeletch browser tab, live. Each call is one undo step for the user; ' +
      'batch makes many edits one step.\n' +
      '1. get_status: confirm a tab is connected (usable: true); otherwise relay its hint to the user.\n' +
      '2. get_guide once (works offline): element fields, paints, fonts, widgets, conventions.\n' +
      '3. get_document returns a cheap outline (boxes as [x, y, w, h]); get_elements gives full fields for what you ' +
      'will change, by ids or search filters. Wherever a tool takes ids, group ids work too.\n' +
      '4. Edit with targeted tools (add_elements, insert_widget, update_elements, transform_elements, ' +
      'duplicate_elements, arrange_elements…), several at once in batch. Results carry ids, boxes and warnings.\n' +
      '5. check_layout to catch clipped or overlapping text and off-artboard elements, screenshot (crop with ids or ' +
      'region) to look, select to show the user.\n' +
      'Files: open_document, save_document and export_png read and write .wireframe and .png files on disk ' +
      'directly, so documents and images never pass through the conversation.',
  },
)

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type ToolResult = { content: Content[]; isError?: boolean }

function text(value: string): Content {
  return { type: 'text', text: value }
}

function json(value: unknown): Content {
  return text(JSON.stringify(value) ?? 'null')
}

/** Run a tool body; any thrown error becomes a tool error the agent can read. */
async function run(body: () => Promise<Content[]>): Promise<ToolResult> {
  try {
    return { content: await body() }
  } catch (err) {
    return { content: [text(errorMessage(err))], isError: true }
  }
}

/** Forward a browser method by name and present its result (compact JSON by default). */
function relay(
  method: string,
  params: Record<string, unknown> = {},
  present: (result: unknown) => Content[] = (result) => [json(result)],
): Promise<ToolResult> {
  return run(async () => present(await bridge.call(method, params)))
}

type Shot = {
  artboardId: string
  region?: number[]
  scale?: number
  width: number
  height: number
  image: string
  mimeType: string
  note?: string
}

/** Editing tools by name, with the schema batch validates their args against. */
const editSchemas = new Map<string, z.ZodObject>()

function editTool<T extends z.ZodRawShape>(
  name: string,
  config: { title: string; description: string; input: T; annotations: typeof additive },
) {
  const inputSchema = strict(config.input)
  editSchemas.set(name, inputSchema)
  server.registerTool(
    name,
    { title: config.title, description: config.description, inputSchema, annotations: config.annotations },
    (args: Record<string, unknown>) => relay(name, args),
  )
}

// ---- Tools: status and reading ---------------------------------------------

server.registerTool(
  'get_status',
  {
    title: 'Bridge status',
    description:
      'Whether tools can reach a Skeletch tab right now. Returns { role: "owner" | "peer" | "unavailable", usable, ' +
      'port, version, protocol, editorConnected, editorUrl, editorProtocol, openTabs, peers } and a hint when ' +
      'something needs the user (no tab attached, or a tab running older code that needs a reload). ' +
      'A peer relays through the agent session that owns the port.',
    annotations: readOnly,
  },
  () => run(async () => [json(await bridge.status())]),
)

server.registerTool(
  'get_guide',
  {
    title: 'Guide',
    description:
      'How to edit well: workflow, conventions, element fields, paint syntax, text sizing, the font catalog and ' +
      'the widget list. Read it once per session; it works without a Skeletch tab.',
    annotations: readOnly,
  },
  () => run(async () => [text(buildAgentGuide())]),
)

server.registerTool(
  'get_document',
  {
    title: 'Read document',
    description:
      'The live document. detail "outline" (default): per artboard a back-to-front layer tree of groups ' +
      '{ groupId, name, kind, box, children } and elements { id, type, name, box: [x, y, w, h], text } plus ' +
      'variables, components, active artboard and selection. "compact": every element with default-valued fields ' +
      'left out. "full": the raw .wireframe document (to keep a copy on disk use save_document instead). Image ' +
      'fills are summarized unless includeImages is true.',
    inputSchema: strict({
      detail: z.enum(['outline', 'compact', 'full']).optional(),
      artboardId: z.string().optional().describe('Only this artboard'),
      includeImages: z.boolean().optional().describe('Include full data: URLs for image fills (large)'),
    }),
    annotations: readOnly,
  },
  // Always explicit: a tab treats a missing detail as "full" for older servers.
  (args) => relay('get_document', { ...args, detail: args.detail ?? 'outline' }),
)

server.registerTool(
  'get_elements',
  {
    title: 'Get or find elements',
    description:
      'Full element records (default-valued fields left out; they feed straight back into update_elements). ' +
      'Pass ids (element or group ids) for specific elements, and/or filters to search: text and name are ' +
      'case-insensitive substrings (name also matches group names), type, groupKind, artboardId, within ' +
      '(elements fully inside a rect on that artboard). Filters combine with AND. Returns { elements, total }.',
    inputSchema: strict({
      ids: z.array(z.string()).optional().describe('Element ids or group ids'),
      text: z.string().optional(),
      name: z.string().optional(),
      type: elementType.optional(),
      groupKind: z.string().optional(),
      artboardId: z.string().optional(),
      within: rect.optional().describe('Artboard-local rect; with no artboardId the active artboard'),
      limit: z.number().int().positive().optional().describe('Default 50'),
      includeImages: z.boolean().optional(),
    }),
    annotations: readOnly,
  },
  (args) => relay('get_elements', args),
)

server.registerTool(
  'get_selection',
  {
    title: 'Read selection',
    description: 'The active artboard and the elements the user has selected in the editor, as full element records.',
    annotations: readOnly,
  },
  () => relay('get_selection'),
)

server.registerTool(
  'screenshot',
  {
    title: 'Screenshot',
    description:
      'Render to PNG (the same renderer as Export) and return the image. Defaults to the whole active artboard. ' +
      'ids (element or group ids) crops to them plus padding; region crops to a rect. Crops are enlarged so detail ' +
      'stays legible; scale overrides that. The long side is capped at 1568px. Reports the region and scale used. ' +
      'To write a PNG file instead, use export_png.',
    inputSchema: strict({
      artboardId: z.string().optional(),
      ids: z.array(z.string()).optional().describe('Crop to these elements or groups'),
      region: rect.optional().describe('Crop to this artboard-local rect'),
      padding: z.number().min(0).optional().describe('Around ids, px (default 16)'),
      isolate: z.boolean().optional().describe('Paint only the ids, without what overlaps them'),
      scale: z.number().positive().max(8).optional().describe('Output px per artboard px'),
    }),
    annotations: readOnly,
  },
  (args) =>
    // Larger images get downscaled by the model API anyway.
    relay('screenshot', { ...args, maxSide: 1568 }, (result) => {
      const shot = result as Shot
      const where = shot.region ? `region [${shot.region.join(', ')}]` : 'whole artboard'
      const info = `Artboard ${shot.artboardId}, ${where}, scale ${shot.scale ?? 1} → ${shot.width}×${shot.height}px`
      return [{ type: 'image', data: shot.image, mimeType: shot.mimeType }, text(shot.note ? `${info}. ${shot.note}` : info)]
    }),
)

server.registerTool(
  'check_layout',
  {
    title: 'Check layout',
    description:
      'Lint an artboard (default: active) or some elements without spending image tokens: elements outside their ' +
      'artboard, text that does not fit its box (measured with the real font), text overlapping other text, ' +
      'low-contrast text, zero or tiny sizes, duplicate z, fonts that did not load or are outside the catalog, ' +
      'empty text. Returns ' +
      '{ summary, issues: [{ code, severity, ids, message }] }; each message says how to fix it.',
    inputSchema: strict({
      artboardId: z.string().optional(),
      ids: z.array(z.string()).optional().describe('Only check these elements or groups'),
    }),
    annotations: readOnly,
  },
  (args) => relay('check_layout', args),
)

server.registerTool(
  'measure_text',
  {
    title: 'Measure text',
    description:
      'Measure text with the real font, as the editor lays it out. Without maxWidth lines break only at "\\n". ' +
      'Returns { width, height, lineCount, lines, box: [w, h] } where box is a text box size that fits.',
    inputSchema: strict({
      text: z.string(),
      fontSize: z.number().positive(),
      fontFamily: z.string().optional(),
      fontWeight: z.number().min(100).max(900).optional(),
      italic: z.boolean().optional(),
      lineHeight: z.number().min(0.5).max(5).optional(),
      letterSpacing: z.number().optional(),
      maxWidth: z.number().positive().optional().describe('Wrap at this width'),
    }),
    annotations: readOnly,
  },
  (args) => relay('measure_text', args),
)

server.registerTool(
  'list_widgets',
  {
    title: 'List widgets',
    description:
      'Built-in widget kinds and custom components for insert_widget: size, text part names with their default ' +
      'text, and the other part names. Pass kind for one widget\'s parts with types and boxes.',
    inputSchema: strict({ kind: z.string().optional() }),
    annotations: readOnly,
  },
  (args) => relay('list_widgets', args),
)

// ---- Tools: editing (each also runs inside batch) -----------------------------

editTool('add_elements', {
  title: 'Add elements',
  description:
    'Create atomic elements on an artboard (active artboard if omitted). Omitted fields get per-type defaults; ' +
    'ids and z are assigned unless given (z stacks in array order on top). Text without w and h hugs its text; ' +
    'with only w it wraps and gets the measured height. Pass group to make them one widget (group.id lets later ' +
    'batch commands refer to it). Unknown fields, bad paints and unknown variable ids are errors. Returns ' +
    '{ elements: [{ id, box }], groupId, warnings? } and selects them.',
  input: {
    artboardId: z.string().optional(),
    elements: z.array(strict({ type: elementType, id: z.string().optional(), ...elementFields })).min(1),
    group: strict({
      id: z.string().optional(),
      name: z.string().optional(),
      kind: z.string().optional().describe('e.g. "button", "card", "input", or "group"'),
    }).optional(),
  },
  annotations: additive,
})

editTool('update_elements', {
  title: 'Update elements',
  description:
    'Patch elements; only the fields you pass change. id may be a group id to restyle every member (geometry ' +
    'fields are refused there: use transform_elements). Set artboardId to move an element to another artboard. ' +
    'A literal fill / fontSize / cornerRadius clears its variable binding unless you pass that too. ' +
    'autoSize refits a text box once. Returns { elements: [{ id, box }], warnings? }.',
  input: {
    updates: z
      .array(strict({ id: z.string(), type: elementType.optional(), artboardId: z.string().optional(), ...elementFields }))
      .min(1),
  },
  annotations: patch,
})

editTool('delete_elements', {
  title: 'Delete elements',
  description: 'Delete elements; a group id deletes the whole group. Returns { deleted: ids }.',
  input: { ids },
  annotations: destructive,
})

editTool('transform_elements', {
  title: 'Move / resize as one',
  description:
    'Treat the elements (groups expanded) as one unit: dx/dy move it, x/y put the top-left of its bounds there, ' +
    'w/h scale it into a new size (parts stretch proportionally; font sizes stay unless scaleText), artboardId ' +
    'moves it to another artboard at the same position (combine with x/y). Locked elements are refused. ' +
    'Returns { ids, box, artboardId, warnings? }.',
  input: {
    ids,
    dx: z.number().optional(),
    dy: z.number().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    w: z.number().positive().optional(),
    h: z.number().positive().optional(),
    scaleText: z.boolean().optional().describe('Also scale font sizes by the height factor'),
    artboardId: z.string().optional(),
  },
  annotations: patch,
})

editTool('duplicate_elements', {
  title: 'Duplicate elements',
  description:
    'Copy elements or groups, offset by dx/dy (default 16, or 0 when copying to another artboardId). count makes ' +
    'that many copies with a cumulative offset (lists, grids). A whole group copies into a new group; some members ' +
    'of a group stay in that group. Copies get the source ids plus "-2", "-3", … (the next free number; group ids ' +
    'too), so a batch can address them: duplicating group "card" with its "card-title" gives "card-2" and ' +
    '"card-title-2". Returns { copies: [{ ids, groupIds, box }] } and selects the copies.',
  input: {
    ids,
    dx: z.number().optional(),
    dy: z.number().optional(),
    count: z.number().int().min(1).max(200).optional(),
    artboardId: z.string().optional(),
  },
  annotations: additive,
})

editTool('arrange_elements', {
  title: 'Align / distribute',
  description:
    'Align and/or distribute units on one artboard. Each ids entry is one unit: a group id moves its whole group, ' +
    'an element id moves just that element (even inside a group). align left | center | right | top | middle | ' +
    'bottom; distribute horizontal | vertical spaces units evenly between the outermost (3+), or with a fixed gap ' +
    'from the first. relativeTo "artboard" aligns to / distributes across the artboard (default for a single ' +
    'unit). Locked units stay put. Returns { moved, box, warnings? }.',
  input: {
    ids,
    align: z.enum(['left', 'center', 'right', 'top', 'middle', 'bottom']).optional(),
    distribute: z.enum(['horizontal', 'vertical']).optional(),
    gap: z.number().optional().describe('Fixed px between neighbours when distributing'),
    relativeTo: z.enum(['selection', 'artboard']).optional(),
  },
  annotations: patch,
})

editTool('group_elements', {
  title: 'Group elements',
  description:
    'Group elements and groups on one artboard into a new group (groups are flat: member groups merge into it). ' +
    'id names the new group. Returns { groupId, ids, box }.',
  input: { ids, id: z.string().optional(), name: z.string().optional(), kind: z.string().optional() },
  annotations: additive,
})

editTool('ungroup', {
  title: 'Ungroup',
  description: 'Dissolve a group; its elements stay in place. Returns { ungrouped, ids }.',
  input: { groupId: z.string() },
  annotations: patch,
})

editTool('reorder_elements', {
  title: 'Reorder layers',
  description:
    'Change stacking order within each element\'s artboard: front / back move to the top / bottom, forward / ' +
    'backward move one step. Returns { action, z: { id: newZ } }.',
  input: { ids, action: z.enum(['front', 'back', 'forward', 'backward']) },
  annotations: { ...patch, idempotentHint: false },
})

editTool('insert_widget', {
  title: 'Insert widget',
  description:
    'Insert a built-in widget (button, input, textarea, search, dropdown, checkbox, radio, switch, slider, image, ' +
    'avatar, badge, progress, navbar, tabs, tabbar, card, list, table, modal, slideshow, grid) or a custom ' +
    'component (id or name) as one group. x/y place its center (anchor "top-left" for the corner); default the ' +
    'artboard center. w/h stretch it (font sizes stay). text relabels it: a string for a widget with one text ' +
    'part, or { "Part name": "text" } (list_widgets has the names). id sets the group id and makes part ids ' +
    '"<id>/<part-name-slug>". Returns { groupId, box, parts: [{ id, name, type }], warnings? }.',
  input: {
    kind: z.string().describe('Built-in widget kind, or a custom component id or name'),
    artboardId: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    anchor: z.enum(['center', 'top-left']).optional(),
    w: z.number().positive().optional(),
    h: z.number().positive().optional(),
    text: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
    name: z.string().optional().describe('Group name'),
    id: z.string().optional().describe('Group id to use'),
  },
  annotations: additive,
})

editTool('create_component', {
  title: 'Create component',
  description:
    'Save elements or groups (one artboard) as a reusable custom component; insert copies with insert_widget ' +
    'by its name or id. The originals stay as they are. Returns { id, name, size, parts }.',
  input: { ids, name: z.string().min(1) },
  annotations: additive,
})

editTool('delete_component', {
  title: 'Delete component',
  description: 'Remove a custom component (id or name) from the library; inserted copies stay.',
  input: { id: z.string().describe('Component id or name') },
  annotations: destructive,
})

editTool('add_artboard', {
  title: 'Add artboard',
  description:
    'Add an artboard from a preset (phone 390×844, tablet 768×1024, desktop 1440×900), a custom size, or as a ' +
    'copy of another artboard with all its elements (copyFrom; returns idMap and groupIdMap from old to new ids). ' +
    'Placed right of the existing boards unless x/y are given. It becomes the active artboard.',
  input: {
    name: z.string().optional(),
    presetId: z.enum(['phone', 'tablet', 'desktop', 'custom']).optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    copyFrom: z.string().optional().describe('Artboard id to duplicate'),
    x: z.number().optional(),
    y: z.number().optional(),
    id: z.string().optional(),
  },
  annotations: additive,
})

editTool('update_artboard', {
  title: 'Update artboard',
  description: 'Rename, resize (preset or width/height), or move an artboard.',
  input: {
    id: z.string(),
    name: z.string().optional(),
    presetId: z.enum(['phone', 'tablet', 'desktop']).optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  },
  annotations: patch,
})

editTool('delete_artboard', {
  title: 'Delete artboard',
  description: 'Delete an artboard and every element on it.',
  input: { id: z.string() },
  annotations: destructive,
})

editTool('set_variable', {
  title: 'Set variable',
  description:
    'Create a design variable, or update one by id (bound elements follow the new value). type and name are ' +
    'required when creating; pass id to choose it (to bind it later in the same batch).',
  input: {
    id: z.string().optional(),
    name: z.string().optional(),
    type: z.enum(['color', 'number']).optional(),
    value: z.union([z.string(), z.number()]).describe('"#rrggbb" for colors'),
  },
  // Without an id every call creates another variable.
  annotations: { ...patch, idempotentHint: false },
})

editTool('delete_variable', {
  title: 'Delete variable',
  description: 'Delete a variable; bound elements keep their current values.',
  input: { id: z.string() },
  annotations: destructive,
})

editTool('select', {
  title: 'Select in editor',
  description:
    'Select elements or groups in the editor to point the user at them (empty ids clears). reveal (default true) ' +
    'pans and, if needed, zooms out the user\'s view so the selection, or the artboard when ids is empty, is ' +
    'visible. Not an undo step.',
  input: { ids: z.array(z.string()), artboardId: z.string().optional(), reveal: z.boolean().optional() },
  annotations: patch,
})

// Registered after the editing tools so it knows all of them.
server.registerTool(
  'batch',
  {
    title: 'Batch edits',
    description:
      'Run editing tools in order against the evolving document and apply the result as ONE undo step, all or ' +
      `nothing: if any command fails, nothing is applied and the error names its index. Tools: ${[...editSchemas.keys()].join(', ')}. ` +
      'args are exactly what that tool takes. Refer to things created earlier in the batch by ids you supply ' +
      '(add_elements element id / group.id, insert_widget id, add_artboard id, set_variable id). ' +
      'Returns { applied, results: [one result per command] }.',
    inputSchema: strict({
      commands: z
        .array(
          strict({
            tool: z.enum([...editSchemas.keys()] as [string, ...string[]]),
            args: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .min(1)
        .max(500),
    }),
    annotations: { ...additive, destructiveHint: true },
  },
  ({ commands }) =>
    run(async () => {
      const checked = commands.map(({ tool, args = {} }, i) => {
        const parsed = editSchemas.get(tool)!.safeParse(args)
        if (!parsed.success) {
          throw new Error(`commands[${i}] (${tool}) is invalid, so nothing was applied: ${formatIssues(parsed.error)}`)
        }
        return { tool, args: parsed.data }
      })
      return [json(await bridge.call('batch', { commands: checked }))]
    }),
)

server.registerTool(
  'replace_document',
  {
    title: 'Replace document',
    description:
      'Replace the whole document with a .wireframe JSON object (schema: the Agent prompt in the app, or ' +
      'get_document detail "full"). The user can undo it. To load a file from disk use open_document instead.',
    inputSchema: strict({ document: z.record(z.string(), z.unknown()) }),
    annotations: destructive,
  },
  (args) => relay('replace_document', args),
)

server.registerTool(
  'undo',
  {
    title: 'Undo',
    description:
      'Undo the last change in the editor (yours or the user\'s; a batch is one change). Returns { undone } ' +
      '(false when there was nothing to undo).',
    annotations: { ...destructive, idempotentHint: false },
  },
  () => relay('undo'),
)

server.registerTool(
  'redo',
  {
    title: 'Redo',
    description: 'Redo the last undone change. Returns { redone } (false when there was nothing to redo).',
    annotations: { ...destructive, idempotentHint: false },
  },
  () => relay('redo'),
)

// ---- Tools: files ----------------------------------------------------------
// These run in this process with node:fs, so documents and images go straight between
// the editor and the disk instead of through the conversation.

server.registerTool(
  'save_document',
  {
    title: 'Save document to file',
    description:
      'Write the live document, images included, to a .wireframe file (overwrites it; creates missing folders). ' +
      'Returns { path, bytes, artboards, elements, variables, components }.',
    inputSchema: strict({ path: wireframePath }),
    annotations: destructive,
  },
  ({ path }) =>
    run(async () => {
      const file = resolveFile(path, '.wireframe')
      const doc = await bridge.call('get_document', { detail: 'full', includeImages: true })
      if (!isRecord(doc) || doc.format !== 'wireframe') throw new Error('Skeletch returned no document')
      // selectedIds is editor view state, not part of the file format.
      const { selectedIds: _selection, ...saved } = doc
      const bytes = await writeFileCreatingDirs(file, `${JSON.stringify(saved, null, 2)}\n`)
      return [json({ path: file, bytes, ...countDocument(saved) })]
    }),
)

server.registerTool(
  'open_document',
  {
    title: 'Open document from file',
    description:
      'Load a .wireframe file into the editor, replacing the current document (the user can undo it). ' +
      'Returns { path, artboards, elements, variables }.',
    inputSchema: strict({ path: wireframePath }),
    annotations: destructive,
  },
  ({ path }) =>
    run(async () => {
      const file = resolveFile(path, '.wireframe')
      const document = await readWireframe(file)
      const counts = await bridge.call('replace_document', { document })
      return [json({ path: file, ...(isRecord(counts) ? counts : {}) })]
    }),
)

server.registerTool(
  'export_png',
  {
    title: 'Export artboard to PNG file',
    description:
      'Render an artboard (the active one if artboardId is omitted) at scale (default 1) and write it to a .png ' +
      'file (overwrites it; creates missing folders). Returns { path, bytes, artboardId, width, height } in ' +
      'pixels, not the image.',
    inputSchema: strict({ path: pngPath, artboardId: z.string().optional(), scale: z.number().positive().max(4).optional() }),
    annotations: destructive,
  },
  ({ path, artboardId, scale }) =>
    run(async () => {
      const file = resolveFile(path, '.png')
      const shot = (await bridge.call('screenshot', { artboardId, scale: scale ?? 1, maxSide: 16384 })) as Shot
      const png = Buffer.from(shot.image, 'base64')
      const size = pngSize(png) ?? { width: shot.width, height: shot.height }
      const bytes = await writeFileCreatingDirs(file, png)
      return [json({ path: file, bytes, artboardId: shot.artboardId, ...size })]
    }),
)

// ---- Start -----------------------------------------------------------------

bridge.start()
await server.connect(new StdioServerTransport())
// The agent session is gone once stdin ends; exit so an orphaned owner does not hold the port forever.
process.stdin.on('end', () => process.exit(0))
