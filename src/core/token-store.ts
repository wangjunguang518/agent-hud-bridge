/** Persistent bearer token loader matching Even Terminal's stable-token ergonomics. */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

interface StoredConfig {
  token?: string
}

export interface ResolveTokenOptions {
  readonly cliToken?: string
  readonly envToken?: string
  readonly ephemeral?: boolean
  readonly configPath?: string
}

export const DEFAULT_CONFIG_PATH = path.join(homedir(), '.agent-hud-bridge', 'config.json')

export function generateToken(): string {
  return randomBytes(24).toString('base64url')
}

export function tokensMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function resolveBridgeToken(options: ResolveTokenOptions = {}): Promise<{
  token: string
  source: 'cli' | 'env' | 'ephemeral' | 'config'
}> {
  if (options.cliToken && options.cliToken.trim().length > 0) {
    return { token: options.cliToken.trim(), source: 'cli' }
  }
  if (options.envToken && options.envToken.trim().length > 0) {
    return { token: options.envToken.trim(), source: 'env' }
  }
  if (options.ephemeral) {
    return { token: generateToken(), source: 'ephemeral' }
  }

  const configPath = options.configPath ?? DEFAULT_CONFIG_PATH
  let existing: StoredConfig = {}
  try {
    const raw = await readFile(configPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) {
      existing = parsed as StoredConfig
    }
  } catch (readError) {
    // Missing or unreadable config initializes a new persisted token.
    void readError
  }

  if (typeof existing.token === 'string' && existing.token.trim().length > 0) {
    return { token: existing.token.trim(), source: 'config' }
  }

  const token = generateToken()
  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 })
  await writeFile(configPath, JSON.stringify({ ...existing, token }, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
  return { token, source: 'config' }
}
