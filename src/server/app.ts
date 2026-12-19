/**
 * Even Terminal Mode–compatible HTTP + SSE bridge server built on Hono.
 * Endpoints:
 *   GET  /api/info
 *   GET  /api/providers
 *   GET  /api/sessions
 *   GET  /api/sessions/:id/history
 *   GET  /api/events (SSE with Last-Event-ID / ?afterSeq= replay)
 *   POST /api/prompt
 *   POST /api/permission-response
 *   POST /api/question-response
 *   POST /api/interrupt
 *   POST /api/demo/scenario
 */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { Hono, type Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { BridgeEventBus } from '../core/event-bus.ts'
import { tokensMatch } from '../core/token-store.ts'
import { sortSessionsForHud, type AgentProvider, type SessionSnapshot } from '../core/types.ts'
import { DemoAgentProvider, type DemoScenarioKind } from '../providers/demo-provider.ts'

const AUTH_COOKIE_NAME = 'hud_bridge_token'
const HEARTBEAT_MS = 15_000

const promptSchema = z.object({
  providerId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  title: z.string().min(1).max(80).optional(),
  text: z.string().min(1).max(16_000),
})

const permissionResponseSchema = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  decision: z.enum(['allow', 'deny']),
  optionId: z.string().min(1).optional(),
})

const questionResponseSchema = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  selectedKey: z.string().min(1).optional(),
  customText: z.string().min(1).max(4_000).optional(),
}).refine(data => data.selectedKey !== undefined || data.customText !== undefined, {
  message: 'Either selectedKey or customText is required',
})

const interruptSchema = z.object({
  sessionId: z.string().min(1),
})

const demoScenarioSchema = z.object({
  kind: z.enum(['multi-session', 'approval', 'question', 'error']),
})

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

export interface BridgeServerOptions {
  readonly token: string
  readonly defaultCwd: string
  readonly bus: BridgeEventBus
  readonly providers: ReadonlyMap<string, AgentProvider>
  readonly staticDir?: string
  readonly hostName?: string
  readonly version?: string
  readonly publicUrls?: readonly string[]
}

function extractRequestToken(c: Context): string | undefined {
  const bridgeHeader = c.req.header('x-bridge-token')
  if (bridgeHeader && bridgeHeader.trim().length > 0) {
    return bridgeHeader.trim()
  }
  const authHeader = c.req.header('authorization')
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const candidate = authHeader.slice(7).trim()
    if (candidate.length > 0) return candidate
  }
  const queryToken = c.req.query('token')
  if (queryToken && queryToken.length > 0) return queryToken
  const cookieToken = getCookie(c, AUTH_COOKIE_NAME)
  if (cookieToken && cookieToken.length > 0) return cookieToken
  return undefined
}

function isAuthorized(c: Context, expectedToken: string): boolean {
  const candidate = extractRequestToken(c)
  if (!candidate) return false
  return tokensMatch(candidate, expectedToken)
}

export function createBridgeApp(options: BridgeServerOptions): Hono {
  const {
    token,
    defaultCwd,
    bus,
    providers,
    staticDir,
    hostName = 'agent-hud-bridge',
    version = '0.1.0',
    publicUrls = [],
  } = options

  const app = new Hono()

  const listAllSessions = (): SessionSnapshot[] => {
    const all: SessionSnapshot[] = []
    for (const provider of providers.values()) {
      all.push(...provider.listSessions())
    }
    return sortSessionsForHud(all)
  }

  const findProviderForSession = (sessionId: string): AgentProvider | undefined => {
    for (const provider of providers.values()) {
      if (provider.getSession(sessionId)) return provider
    }
    return undefined
  }

  const chooseDefaultProvider = (): AgentProvider | undefined => {
    for (const preferred of ['antigravity', 'cursor', 'codex', 'claude', 'demo']) {
      const p = providers.get(preferred)
      if (p && p.info.available) return p
    }
    return [...providers.values()][0]
  }

  // Auth middleware for all /api/* routes.
  app.use('/api/*', async (c, next) => {
    if (!isAuthorized(c, token)) {
      return c.json({ error: 'unauthorized', message: 'Missing or invalid bridge token' }, 401)
    }
    await next()
  })

  app.get('/api/info', (c) => {
    return c.json({
      ok: true,
      name: hostName,
      version,
      defaultCwd,
      publicUrls,
      currentSeq: bus.currentSeq,
    })
  })

  app.get('/api/providers', async (c) => {
    const refresh = c.req.query('refresh') === '1'
    const list = await Promise.all(
      [...providers.values()].map(async (provider) => (refresh ? provider.probe() : provider.info)),
    )
    return c.json({ providers: list })
  })

  app.get('/api/sessions', (c) => {
    return c.json({ sessions: listAllSessions() })
  })

  app.get('/api/sessions/:id/history', (c) => {
    const sessionId = c.req.param('id')
    const provider = findProviderForSession(sessionId)
    if (!provider) {
      return c.json({ error: 'not_found', message: `Session not found: ${sessionId}` }, 404)
    }
    return c.json({
      session: provider.getSession(sessionId),
      history: provider.getHistory(sessionId),
    })
  })

  app.get('/api/events', (c) => {
    const afterSeqRaw = c.req.query('afterSeq') ?? c.req.header('last-event-id')
    const afterSeq = afterSeqRaw !== undefined ? Number(afterSeqRaw) : undefined
    const hasReplayCursor = afterSeq !== undefined && Number.isFinite(afterSeq) && afterSeq >= 0

    return streamSSE(c, async (stream) => {
      // Send initial snapshot so clients immediately render full multi-session state.
      await stream.writeSSE({
        id: String(bus.currentSeq),
        event: 'snapshot',
        data: JSON.stringify({
          providers: [...providers.values()].map(p => p.info),
          sessions: listAllSessions(),
          currentSeq: bus.currentSeq,
        }),
      })

      if (hasReplayCursor) {
        for (const missed of bus.replayAfter(afterSeq)) {
          await stream.writeSSE({
            id: String(missed.seq),
            event: missed.type,
            data: JSON.stringify(missed),
          })
        }
      }

      let closed = false
      const writeQueue: Array<Promise<void>> = []

      const unsubscribe = bus.subscribe((event) => {
        if (closed) return
        const p = stream.writeSSE({
          id: String(event.seq),
          event: event.type,
          data: JSON.stringify(event),
        }).catch((writeError) => {
          void writeError
          closed = true
        })
        writeQueue.push(p)
        if (writeQueue.length > 32) writeQueue.shift()
      })

      const heartbeat = setInterval(() => {
        if (closed) return
        void stream.writeSSE({ event: 'ping', data: String(Date.now()) }).catch((pingError) => {
          void pingError
          closed = true
        })
      }, HEARTBEAT_MS)

      stream.onAbort(() => {
        closed = true
        clearInterval(heartbeat)
        unsubscribe()
      })

      while (!closed) {
        await stream.sleep(1_000)
      }
      clearInterval(heartbeat)
      unsubscribe()
    })
  })

  app.post('/api/prompt', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = promptSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const { providerId, sessionId, cwd, title, text } = parsed.data

    if (sessionId) {
      const provider = findProviderForSession(sessionId)
      if (!provider) {
        return c.json({ error: 'not_found', message: `Session not found: ${sessionId}` }, 404)
      }
      // Run asynchronously so HTTP returns promptly while SSE streams progress (Fast ACK / Slow Worker).
      void provider.sendPrompt(sessionId, text).catch((err) => {
        process.stderr.write(`[bridge] prompt error on ${sessionId}: ${String(err)}\n`)
      })
      return c.json({ ok: true, sessionId, providerId: provider.info.id, session: provider.getSession(sessionId) }, 202)
    }

    const provider = providerId ? providers.get(providerId) : chooseDefaultProvider()
    if (!provider) {
      return c.json({ error: 'provider_not_found', message: `Unknown provider: ${providerId ?? 'none'}` }, 404)
    }
    if (!provider.info.available) {
      return c.json({
        error: 'provider_unavailable',
        message: provider.info.reason ?? `Provider ${provider.info.id} is unavailable`,
      }, 503)
    }
    const created = await provider.createSession(cwd ?? defaultCwd, title)
    void provider.sendPrompt(created.id, text).catch((err) => {
      process.stderr.write(`[bridge] prompt error on ${created.id}: ${String(err)}\n`)
    })
    return c.json({ ok: true, sessionId: created.id, providerId: provider.info.id, session: created }, 201)
  })

  app.post('/api/permission-response', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = permissionResponseSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const { sessionId, requestId, decision, optionId } = parsed.data
    const provider = findProviderForSession(sessionId)
    if (!provider) {
      return c.json({ error: 'not_found', message: `Session not found: ${sessionId}` }, 404)
    }
    try {
      await provider.respondPermission(sessionId, requestId, decision, optionId)
      return c.json({ ok: true, sessionId, requestId, decision })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return c.json({ error: 'permission_error', message }, 404)
    }
  })

  app.post('/api/question-response', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = questionResponseSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const { sessionId, requestId, selectedKey, customText } = parsed.data
    const provider = findProviderForSession(sessionId)
    if (!provider) {
      return c.json({ error: 'not_found', message: `Session not found: ${sessionId}` }, 404)
    }
    try {
      await provider.respondQuestion(sessionId, requestId, {
        ...(selectedKey ? { selectedKey } : {}),
        ...(customText ? { customText } : {}),
      })
      return c.json({ ok: true, sessionId, requestId })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return c.json({ error: 'question_error', message }, 404)
    }
  })

  app.post('/api/interrupt', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = interruptSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const { sessionId } = parsed.data
    const provider = findProviderForSession(sessionId)
    if (!provider) {
      return c.json({ error: 'not_found', message: `Session not found: ${sessionId}` }, 404)
    }
    await provider.interrupt(sessionId)
    return c.json({ ok: true, sessionId })
  })

  app.post('/api/demo/scenario', async (c) => {
    const demo = providers.get('demo')
    if (!(demo instanceof DemoAgentProvider)) {
      return c.json({ error: 'demo_disabled', message: 'Demo provider is not enabled' }, 404)
    }
    const body = await c.req.json().catch(() => null)
    const parsed = demoScenarioSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const session = await demo.triggerScenario(parsed.data.kind as DemoScenarioKind)
    return c.json({ ok: true, session })
  })

  // Static Web HUD serving with seamless ?token=... cookie exchange for QR scans.
  app.get('*', async (c) => {
    const reqPath = c.req.path
    const queryToken = c.req.query('token')
    if (queryToken && tokensMatch(queryToken, token)) {
      setCookie(c, AUTH_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 30,
      })
    }

    if (!staticDir) {
      return c.text('agent-hud-bridge running (no static Web HUD built)', 200)
    }

    const safeRel = reqPath === '/' ? 'index.html' : path.posix.normalize(reqPath).replace(/^\/+/, '')
    if (safeRel.startsWith('..')) {
      return c.text('Forbidden', 403)
    }
    const fullPath = path.join(staticDir, safeRel)
    let fileToServe = fullPath
    try {
      const info = await stat(fileToServe)
      if (!info.isFile()) throw new Error('not a file')
    } catch (missingError) {
      void missingError
      // SPA fallback to index.html for non-asset routes.
      fileToServe = path.join(staticDir, 'index.html')
    }

    try {
      const data = await readFile(fileToServe)
      const ext = path.extname(fileToServe).toLowerCase()
      const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      return c.body(new Uint8Array(data), 200, {
        'content-type': contentType,
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      })
    } catch (readError) {
      void readError
      return c.text('Web HUD build not found. Run `pnpm run build` first.', 503)
    }
  })

  return app
}
