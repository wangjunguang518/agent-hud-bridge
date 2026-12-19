#!/usr/bin/env node
/**
 * CLI launcher for `agent-hud-bridge`.
 * Probes installed local ACP agents (Antigravity, Cursor, Codex, Claude Code),
 * starts the authenticated HTTP/SSE server + Web HUD, and prints a scannable QR code.
 */

import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import qrcode from 'qrcode-terminal'
import { BridgeEventBus } from './core/event-bus.ts'
import { resolveBridgeToken } from './core/token-store.ts'
import { createDefaultProviders } from './providers/registry.ts'
import { createBridgeApp } from './server/app.ts'

interface CliArgs {
  port: number
  host: string
  cwd: string
  token?: string
  ephemeralToken: boolean
  publicUrl?: string
  qr: boolean
  includeDemo: boolean
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    port: Number(process.env.PORT || 3456),
    host: process.env.BIND_HOST || '0.0.0.0',
    cwd: process.cwd(),
    ephemeralToken: false,
    qr: true,
    includeDemo: process.env.NO_DEMO !== '1',
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    switch (flag) {
      case '--port':
      case '-p':
        args.port = Number(argv[++i])
        break
      case '--host':
        args.host = argv[++i] ?? args.host
        break
      case '--cwd':
      case '-d':
        args.cwd = path.resolve(argv[++i] ?? args.cwd)
        break
      case '--token':
      case '-t':
        args.token = argv[++i]
        break
      case '--ephemeral-token':
        args.ephemeralToken = true
        break
      case '--public-url':
        args.publicUrl = argv[++i]
        break
      case '--no-qr':
        args.qr = false
        break
      case '--no-demo':
        args.includeDemo = false
        break
      case '--help':
      case '-h':
        process.stdout.write(
          [
            'agent-hud-bridge — Even Terminal Mode–inspired multi-agent HUD bridge',
            '',
            'Usage: agent-hud-bridge [options]',
            '  --port, -p <num>     HTTP/SSE port (default: $PORT or 3456)',
            '  --host <addr>        Bind host (default: 0.0.0.0)',
            '  --cwd, -d <dir>      Default workspace directory for new sessions',
            '  --token, -t <token>  Fixed bearer token (else persisted in ~/.agent-hud-bridge/config.json)',
            '  --ephemeral-token    Generate a fresh token on every start',
            '  --public-url <url>   External URL (e.g. Tailscale / Cloud Run) to display in QR',
            '  --no-qr              Do not print QR code in terminal',
            '  --no-demo            Disable built-in Demo Simulator provider',
            '',
          ].join('\n'),
        )
        process.exit(0)
        break
      default:
        break
    }
  }
  return args
}

function detectLanIp(): string | undefined {
  const nets = networkInterfaces()
  for (const entries of Object.values(nets)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address
      }
    }
  }
  return undefined
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const { token, source } = await resolveBridgeToken({
    ...(args.token ? { cliToken: args.token } : {}),
    ...(process.env.BRIDGE_TOKEN ? { envToken: process.env.BRIDGE_TOKEN } : {}),
    ephemeral: args.ephemeralToken,
  })

  const bus = new BridgeEventBus()
  const providers = createDefaultProviders({
    emit: (type, payload, sessionId) => bus.emit(type, payload, sessionId),
    cwd: args.cwd,
    includeDemo: args.includeDemo,
  })

  const probed = await Promise.all([...providers.values()].map(p => p.probe()))
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const staticDir = path.join(scriptDir, 'web')

  const publicUrls: string[] = []
  if (args.publicUrl) publicUrls.push(args.publicUrl.replace(/\/+$/, ''))

  const app = createBridgeApp({
    token,
    defaultCwd: args.cwd,
    bus,
    providers,
    staticDir,
    publicUrls,
  })

  const server = serve({
    fetch: app.fetch,
    hostname: args.host,
    port: args.port,
  }, (info) => {
    const port = info.port
    const lanIp = detectLanIp()
    const localUrl = `http://127.0.0.1:${port}/?token=${token}`
    const lanUrl = lanIp ? `http://${lanIp}:${port}/?token=${token}` : undefined
    const qrUrl = args.publicUrl
      ? `${args.publicUrl.replace(/\/+$/, '')}/?token=${token}`
      : (lanUrl ?? localUrl)

    process.stdout.write('\n  agent-hud-bridge listening\n')
    process.stdout.write(`  Local:  ${localUrl}\n`)
    if (lanUrl) process.stdout.write(`  LAN:    ${lanUrl}\n`)
    if (args.publicUrl) process.stdout.write(`  Public: ${qrUrl}\n`)
    process.stdout.write(`  Token:  ${source} (persisted across restarts unless --ephemeral-token)\n\n`)
    process.stdout.write('  Providers:\n')
    for (const p of probed) {
      const badge = p.available ? '✓' : '·'
      const detail = p.available ? (p.version ?? 'ready') : (p.reason ?? 'unavailable')
      process.stdout.write(`    ${badge} ${p.id.padEnd(12)} ${p.displayName.padEnd(16)} ${detail}\n`)
    }
    process.stdout.write('\n')

    if (args.qr) {
      qrcode.generate(qrUrl, { small: true })
    }
  })

  const shutdown = async (signal: string) => {
    process.stdout.write(`\n  Shutting down (${signal})…\n`)
    server.close()
    await Promise.all([...providers.values()].map(p => p.dispose()))
    process.exit(0)
  }

  process.once('SIGINT', () => { void shutdown('SIGINT') })
  process.once('SIGTERM', () => { void shutdown('SIGTERM') })
}

main().catch((error) => {
  process.stderr.write(`agent-hud-bridge failed: ${String(error)}\n`)
  process.exit(1)
})
