import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { AgentCommandError, runAgentCommand, type AgentOutcome, type AgentState } from './agentCommands'
import { AGENT_PROTOCOL } from './constants'

/**
 * Live link to the Skeletch MCP server (mcp/server.ts). The server listens on localhost;
 * this tab connects as a WebSocket client and runs the commands it relays from the agent.
 */

export const DEFAULT_AGENT_PORT = 7331
const ENABLED_KEY = 'skeletch:agent-bridge'
const MAX_RETRY_MS = 10_000

export type AgentBridgeStatus = 'off' | 'connecting' | 'connected'

type BridgeRequest = { id: number; method: string; params?: Record<string, unknown> }

function agentPort(): number {
  const param = new URLSearchParams(window.location.search).get('agentPort')
  const port = Number(param)
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_AGENT_PORT
}

/** On by default in dev; the deployed app connects only after the user opts in. */
function initialEnabled(): boolean {
  if (new URLSearchParams(window.location.search).has('agent')) return true
  try {
    const stored = localStorage.getItem(ENABLED_KEY)
    if (stored != null) return stored === '1'
  } catch {
    /* storage unavailable */
  }
  return import.meta.env.DEV
}

export function useAgentBridge({
  getState,
  apply,
  history,
}: {
  getState: () => AgentState
  /** Apply the outcome's state and reveal. */
  apply: (outcome: AgentOutcome) => void
  /** Step the editor's history; false when there was nothing to step to. */
  history: (direction: 'undo' | 'redo') => boolean
}) {
  const [enabled, setEnabledState] = useState(initialEnabled)
  const [status, setStatus] = useState<AgentBridgeStatus>('off')
  const handlers = useRef({ getState, apply, history })
  handlers.current = { getState, apply, history }

  const setEnabled = (on: boolean) => {
    setEnabledState(on)
    try {
      localStorage.setItem(ENABLED_KEY, on ? '1' : '0')
    } catch {
      /* storage unavailable */
    }
  }

  useEffect(() => {
    if (!enabled) {
      setStatus('off')
      return
    }
    let socket: WebSocket | null = null
    let retryTimer = 0
    let retryMs = 1000
    let closed = false
    // Commands run one at a time so each sees the state the previous one produced.
    let queue = Promise.resolve()

    const handle = async (req: BridgeRequest) => {
      try {
        const outcome = await runAgentCommand(handlers.current.getState(), req.method, req.params)
        let result = outcome.result
        // Render synchronously so the next command reads the updated state.
        const direction = outcome.history
        if (direction) {
          let stepped = false
          flushSync(() => {
            stepped = handlers.current.history(direction)
          })
          result = direction === 'undo' ? { undone: stepped } : { redone: stepped }
          if (!stepped) Object.assign(result as object, { note: `Nothing to ${direction}` })
        } else if (outcome.next || outcome.reveal) {
          flushSync(() => handlers.current.apply(outcome))
        }
        socket?.send(JSON.stringify({ id: req.id, result }))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!(err instanceof AgentCommandError)) console.error('[agent bridge]', err)
        socket?.send(JSON.stringify({ id: req.id, error: message }))
      }
    }

    const connect = () => {
      setStatus('connecting')
      socket = new WebSocket(`ws://127.0.0.1:${agentPort()}`)
      socket.onopen = () => {
        retryMs = 1000
        setStatus('connected')
        socket?.send(
          JSON.stringify({
            type: 'hello',
            title: document.title,
            url: window.location.href,
            protocol: AGENT_PROTOCOL,
          }),
        )
      }
      socket.onmessage = (event) => {
        let req: BridgeRequest
        try {
          req = JSON.parse(String(event.data))
        } catch {
          return
        }
        if (typeof req.id !== 'number' || typeof req.method !== 'string') return
        queue = queue.then(() => handle(req))
      }
      socket.onclose = () => {
        socket = null
        if (closed) return
        setStatus('connecting')
        retryTimer = window.setTimeout(connect, retryMs)
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
      }
    }

    connect()
    return () => {
      closed = true
      window.clearTimeout(retryTimer)
      socket?.close()
      setStatus('off')
    }
  }, [enabled])

  return { enabled, setEnabled, status }
}
