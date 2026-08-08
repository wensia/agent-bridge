import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { randomBytes, createHmac } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

const SECRET_PATH = `${homedir()}/.agent-bridge/pairing-secret`

/**
 * 加载（或首次生成）配对码。
 *
 * 优先级：AGENT_BRIDGE_SECRET 环境变量 > 本地 secret 文件。
 * 文件权限 0600——它能驱动一个已登录的浏览器，等价于凭据。
 * 生成用 O_EXCL 独占创建：多进程首次并发启动时，没抢到的进程重新读文件，
 * 不会各自生成不同的 secret 互相覆盖。
 */
export function loadPairingSecret(): string {
  const fromEnv = process.env.AGENT_BRIDGE_SECRET
  if (fromEnv && fromEnv.length >= 16) return fromEnv

  try {
    const existing = readFileSync(SECRET_PATH, 'utf8').trim()
    if (existing.length >= 32) {
      // 读到的也要确认权限没被放宽。
      chmodSync(SECRET_PATH, 0o600)
      return existing
    }
  } catch {
    // 不存在就首次生成
  }

  const secret = randomBytes(32).toString('hex')
  mkdirSync(dirname(SECRET_PATH), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(SECRET_PATH, secret + '\n', { mode: 0o600, flag: 'wx' })
    console.error(`[agent-bridge] 已生成配对码：${SECRET_PATH}`)
    console.error('[agent-bridge] 首次使用请在扩展 popup 里完成配对（粘贴该文件内容）')
    return secret
  } catch (err) {
    // 并发首次启动：别的进程抢先创建了，读它的。
    // 独占创建到内容写完之间有个空文件窗口，所以要校验并重试。
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      for (let i = 0; i < 20; i += 1) {
        const content = readFileSync(SECRET_PATH, 'utf8').trim()
        if (content.length >= 32) return content
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
      }
      throw new Error('配对码文件被创建但内容一直不可用')
    }
    throw err
  }
}

/** HMAC-SHA256，hex。握手证明的唯一用途，别拿去做别的。 */
export function hmacHex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('hex')
}

/** 客户端证明的规范化输入。字段顺序是协议的一部分，两侧必须一致。 */
export function clientProofMessage(parts: {
  serverNonce: string
  clientNonce: string
  role: string
  clientId: string
  protocolVersion: number
}): string {
  return [
    parts.serverNonce,
    parts.clientNonce,
    parts.role,
    parts.clientId,
    String(parts.protocolVersion),
  ].join('|')
}

/** 服务端证明的规范化输入。 */
export function serverProofMessage(serverNonce: string, clientNonce: string): string {
  return ['ack', serverNonce, clientNonce].join('|')
}

/** 恒定时间比较，避免时序侧信道。 */
export function secretEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
