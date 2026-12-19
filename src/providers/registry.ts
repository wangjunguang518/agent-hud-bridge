/** Provider registry wiring Antigravity, Cursor, Codex, Claude Code (via ACP) and optional Demo mode. */

import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { AcpAgentProvider } from '../acp/acp-provider.ts'
import type { AgentProvider, BridgeEventEmitter, ProviderInfo } from '../core/types.ts'
import { DemoAgentProvider } from './demo-provider.ts'

const execFileAsync = promisify(execFile)

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch (err) {
    // Missing or non-executable binary falls back to PATH lookup or unavailable status.
    void err
    return false
  }
}

function resolveCursorCommand(): string {
  const candidates = [
    path.join(homedir(), '.local', 'bin', 'agent'),
    path.join(homedir(), '.cursor', 'bin', 'agent'),
    'agent',
  ]
  for (const candidate of candidates) {
    if (candidate === 'agent') return candidate
    if (isExecutable(candidate)) return candidate
  }
  return 'agent'
}

async function probeBinary(
  base: Omit<ProviderInfo, 'available' | 'version' | 'reason'>,
  missingHint: string,
  versionArgs: readonly string[] = ['--version'],
  resolveCmd?: () => string,
): Promise<ProviderInfo> {
  const cmd = resolveCmd ? resolveCmd() : base.command
  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...versionArgs], { timeout: 3_000 })
    const raw = (stdout || stderr).trim().split('\n')[0] ?? ''
    return {
      ...base,
      command: cmd,
      available: true,
      ...(raw.length > 0 ? { version: raw.slice(0, 80) } : {}),
    }
  } catch (probeError) {
    void probeError
    return {
      ...base,
      command: cmd,
      available: false,
      reason: missingHint,
    }
  }
}

export interface CreateProvidersOptions {
  readonly emit: BridgeEventEmitter
  readonly cwd: string
  readonly includeDemo: boolean
  readonly demoStepDelayMs?: number
}

export function createDefaultProviders(options: CreateProvidersOptions): Map<string, AgentProvider> {
  const map = new Map<string, AgentProvider>()

  const agyBase = {
    id: 'antigravity',
    displayName: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    transport: 'acp' as const,
  }
  map.set('antigravity', new AcpAgentProvider({
    info: { ...agyBase, available: false, reason: 'Not probed yet' },
    emit: options.emit,
    probeFn: () => probeBinary(agyBase, 'Install Antigravity CLI (>= 1.5.15) and ensure `agy` is on PATH'),
  }))

  const cursorBase = {
    id: 'cursor',
    displayName: 'Cursor',
    command: 'agent',
    args: ['acp'],
    transport: 'acp' as const,
  }
  map.set('cursor', new AcpAgentProvider({
    info: { ...cursorBase, available: false, reason: 'Not probed yet' },
    emit: options.emit,
    resolveCommand: () => ({ command: resolveCursorCommand(), args: ['acp'] }),
    probeFn: () => probeBinary(
      cursorBase,
      'Install Cursor CLI (`agent` in PATH or ~/.local/bin/agent)',
      ['--version'],
      resolveCursorCommand,
    ),
  }))

  const codexBase = {
    id: 'codex',
    displayName: 'Codex',
    command: 'codex-acp',
    args: [],
    transport: 'acp' as const,
  }
  map.set('codex', new AcpAgentProvider({
    info: { ...codexBase, available: false, reason: 'Not probed yet' },
    emit: options.emit,
    probeFn: () => probeBinary(codexBase, 'Install adapter: npm i -g @agentclientprotocol/codex-acp'),
  }))

  const claudeBase = {
    id: 'claude',
    displayName: 'Claude Code',
    command: 'claude-agent-acp',
    args: [],
    transport: 'acp' as const,
  }
  map.set('claude', new AcpAgentProvider({
    info: { ...claudeBase, available: false, reason: 'Not probed yet' },
    emit: options.emit,
    probeFn: () => probeBinary(claudeBase, 'Install adapter: npm i -g @agentclientprotocol/claude-agent-acp'),
  }))

  if (options.includeDemo) {
    map.set('demo', new DemoAgentProvider(options.emit, {
      cwd: options.cwd,
      ...(options.demoStepDelayMs === undefined ? {} : { stepDelayMs: options.demoStepDelayMs }),
    }))
  }

  return map
}
