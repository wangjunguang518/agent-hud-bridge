/**
 * Minimal real ACP v1 stdio agent used by `tests/acp-roundtrip.spec.ts` to verify
 * `AcpAgentProvider` end-to-end over real Node stdin/stdout pipes.
 */

import { Readable, Writable } from 'node:stream'
import {
  agent as createAcpAgent,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk'

const cancelledSessions = new Set<string>()
let sessionCounter = 0

const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>
const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
const stream = ndJsonStream(output, input)

const app = createAcpAgent()
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: 'mock-acp-agent', version: '0.1.0' },
  }))
  .onRequest('session/new', () => {
    const sessionId = `mock-session-${++sessionCounter}`
    return { sessionId }
  })
  .onNotification('session/cancel', (ctx) => {
    cancelledSessions.add(ctx.params.sessionId)
  })
  .onRequest('session/prompt', async (ctx) => {
    const { sessionId, prompt } = ctx.params
    cancelledSessions.delete(sessionId)
    const promptText = prompt.map(block => (block.type === 'text' ? block.text : '')).join(' ')

    await conn.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Analyzing task…\n' },
      },
    })

    await conn.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Run bash',
        kind: 'execute',
        rawInput: { command: 'pnpm test' },
      },
    })

    if (promptText.includes('WAIT_CANCEL')) {
      for (let i = 0; i < 40; i++) {
        if (cancelledSessions.has(sessionId)) {
          return { stopReason: 'cancelled' }
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return { stopReason: 'end_turn' }
    }

    const permission = await conn.client.request('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Run bash',
        kind: 'execute',
        rawInput: { command: 'pnpm test' },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })

    if (cancelledSessions.has(sessionId) || permission.outcome.outcome === 'cancelled') {
      return { stopReason: 'cancelled' }
    }

    const decisionLabel = permission.outcome.optionId
    await conn.client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Finished after permission: ${decisionLabel}` },
      },
    })

    return { stopReason: 'end_turn' }
  })

const conn = app.connect(stream)
