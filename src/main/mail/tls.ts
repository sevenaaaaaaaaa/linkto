import { X509Certificate, createHash } from 'node:crypto'
import * as net from 'node:net'
import * as tls from 'node:tls'
import type { AppStore } from '../store'
import type { DesktopTlsCertInfo, DesktopTlsInspectResult, DesktopTrustedCa } from '@shared/tls'

/**
 * 桌面端邮件 TLS 安全模块（macOS / Windows / Linux 统一）：
 *  - 默认严格校验证书（rejectUnauthorized: true），杜绝盲信中间人
 *  - 本机回环地址（127.0.0.1 / localhost / ::1，如 Proton Mail Bridge）免去公网 CA 要求
 *  - 支持用户在设置页导入自定义根 CA（如 Surge / Clash MITM CA、企业自签 CA）或探测服务器证书并精确放行
 *  - 白名单经 Electron safeStorage（macOS 钥匙串 / Windows DPAPI）加密保存
 */

const TRUSTED_CAS_SECRET = 'tls:trusted-cas'

export function isLocalhostHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.')
}

export function formatFingerprint(sha256: string): string {
  const clean = sha256.replace(/[^0-9a-f]/gi, '').toUpperCase()
  return clean.match(/.{1,2}/g)?.join(':') ?? clean
}

function dnField(dn: string, key: string): string {
  for (const line of dn.split(/\r?\n/)) {
    const idx = line.indexOf('=')
    if (idx > 0 && line.slice(0, idx).trim().toUpperCase() === key) {
      return line.slice(idx + 1).trim()
    }
  }
  return ''
}

function displayNameOf(dn: string): string {
  return dnField(dn, 'CN') || dnField(dn, 'O') || dn.split(/\r?\n/)[0]?.trim() || ''
}

function normalizePemFromDer(der: Buffer): string {
  const b64 = der.toString('base64')
  const wrapped = b64.match(/.{1,64}/g)?.join('\n') ?? b64
  return `-----BEGIN CERTIFICATE-----\n${wrapped}\n-----END CERTIFICATE-----`
}

export function parseDesktopPem(rawPem: string): {
  pem: string
  sha256: string
  subject: string
  issuer: string
  isCa: boolean
  validFrom: number
  validTo: number
} {
  const match = rawPem.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/)
  if (!match) {
    throw new Error('无效的 PEM 证书格式（需要包含 -----BEGIN CERTIFICATE----- 与 -----END CERTIFICATE-----）')
  }
  let cert: X509Certificate
  try {
    cert = new X509Certificate(match[0])
  } catch {
    throw new Error('证书内容无法解析为有效的 X.509 证书，请确认完整粘贴')
  }
  const sha256 = createHash('sha256').update(cert.raw).digest('hex')
  return {
    pem: normalizePemFromDer(cert.raw),
    sha256,
    subject: displayNameOf(cert.subject),
    issuer: displayNameOf(cert.issuer),
    isCa: cert.ca,
    validFrom: Date.parse(cert.validFrom) || 0,
    validTo: Date.parse(cert.validTo) || 0
  }
}

export function listTrustedCas(appStore: Pick<AppStore, 'loadSecret'>): DesktopTrustedCa[] {
  const raw = appStore.loadSecret(TRUSTED_CAS_SECRET)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as DesktopTrustedCa[]
    if (!Array.isArray(parsed)) return []
    return parsed.filter(e => e && typeof e.sha256 === 'string' && typeof e.pem === 'string')
  } catch {
    return []
  }
}

function saveTrustedCas(appStore: Pick<AppStore, 'saveSecret' | 'deleteSecret'>, entries: DesktopTrustedCa[]) {
  if (!entries.length) {
    appStore.deleteSecret(TRUSTED_CAS_SECRET)
    return
  }
  appStore.saveSecret(TRUSTED_CAS_SECRET, JSON.stringify(entries))
}

export function addTrustedCa(
  appStore: Pick<AppStore, 'loadSecret' | 'saveSecret' | 'deleteSecret'>,
  input: { pem: string; label?: string; subject?: string; issuer?: string; isCa?: boolean; hosts?: string[] }
): { ok: true; entry: DesktopTrustedCa; entries: DesktopTrustedCa[] } | { ok: false; error: string } {
  let parsed: ReturnType<typeof parseDesktopPem>
  try {
    parsed = parseDesktopPem(input.pem)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  const current = listTrustedCas(appStore)
  const isCa = input.isCa ?? parsed.isCa
  const normHosts = !isCa && input.hosts?.length
    ? [...new Set(input.hosts.map(h => h.trim().toLowerCase()).filter(Boolean))]
    : undefined

  const existing = current.find(e => e.sha256 === parsed.sha256)
  if (existing) {
    const mergedHosts = existing.isCa || isCa
      ? undefined
      : [...new Set([...(existing.hosts ?? []), ...(normHosts ?? [])])]
    const updated: DesktopTrustedCa = {
      ...existing,
      label: input.label?.trim() || existing.label,
      isCa: existing.isCa || isCa,
      ...(mergedHosts ? { hosts: mergedHosts } : { hosts: undefined })
    }
    const next = current.map(e => (e.id === existing.id ? updated : e))
    saveTrustedCas(appStore, next)
    return { ok: true, entry: updated, entries: next }
  }

  const entry: DesktopTrustedCa = {
    id: 'ca-' + parsed.sha256.slice(0, 12),
    label: input.label?.trim() || input.issuer?.trim() || parsed.issuer || parsed.subject || (isCa ? '自定义 CA' : '自定义证书'),
    sha256: parsed.sha256,
    pem: parsed.pem,
    subject: input.subject?.trim() || parsed.subject,
    issuer: input.issuer?.trim() || parsed.issuer,
    isCa,
    ...(normHosts ? { hosts: normHosts } : {}),
    addedAt: Date.now()
  }
  const next = [entry, ...current]
  saveTrustedCas(appStore, next)
  return { ok: true, entry, entries: next }
}

export function removeTrustedCa(
  appStore: Pick<AppStore, 'loadSecret' | 'saveSecret' | 'deleteSecret'>,
  id: string
): DesktopTrustedCa[] {
  const next = listTrustedCas(appStore).filter(e => e.id !== id)
  saveTrustedCas(appStore, next)
  return next
}

function eligibleCasForHost(appStore: Pick<AppStore, 'loadSecret'>, host: string): DesktopTrustedCa[] {
  const lower = (host || '').trim().toLowerCase()
  return listTrustedCas(appStore).filter(e => e.isCa || !e.hosts?.length || e.hosts.includes(lower))
}

/**
 * 为 ImapFlow / Nodemailer 构造安全的 TLS 连接选项：
 *  - 本地回环（如 Proton Mail Bridge）允许自签，避免误伤本机桥接
 *  - 远程服务器始终 rejectUnauthorized: true
 *  - 若用户配置了受信任自定义 CA（如 Surge / Clash CA），与 Node 内置根 CA 合并，既放行公网也放行用户授权的 CA
 */
export function buildMailTlsOptions(
  appStore: Pick<AppStore, 'loadSecret'>,
  host: string
): tls.ConnectionOptions {
  if (isLocalhostHost(host)) {
    return { rejectUnauthorized: false }
  }
  const eligible = eligibleCasForHost(appStore, host)
  if (!eligible.length) {
    return { rejectUnauthorized: true, servername: host }
  }
  return {
    rejectUnauthorized: true,
    servername: host,
    ca: [...tls.rootCertificates, ...eligible.map(e => e.pem)]
  }
}

function readLineFromSocket(sock: net.Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => { cleanup(); reject(new Error('读取协议问候超时')) }, timeoutMs)
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1')
      const idx = buf.indexOf('\r\n')
      if (idx >= 0) {
        cleanup()
        resolve(buf.slice(0, idx))
      }
    }
    const onErr = (err: Error) => { cleanup(); reject(err) }
    const onClose = () => { cleanup(); reject(new Error('连接在握手前关闭')) }
    const cleanup = () => {
      clearTimeout(timer)
      sock.off('data', onData)
      sock.off('error', onErr)
      sock.off('close', onClose)
    }
    sock.on('data', onData)
    sock.on('error', onErr)
    sock.on('close', onClose)
  })
}

async function readSmtpReply(sock: net.Socket, timeoutMs: number): Promise<number> {
  while (true) {
    const line = await readLineFromSocket(sock, timeoutMs)
    if (line.length >= 4 && line[3] === ' ') return Number.parseInt(line.slice(0, 3), 10) || 0
  }
}

async function upgradeStartTls(sock: net.Socket, protocol: 'imap' | 'smtp', timeoutMs: number): Promise<void> {
  if (protocol === 'smtp') {
    if ((await readSmtpReply(sock, timeoutMs)) !== 220) throw new Error('SMTP 服务器拒绝连接')
    sock.write('EHLO linkto.desktop\r\n')
    if ((await readSmtpReply(sock, timeoutMs)) !== 250) throw new Error('SMTP EHLO 失败')
    sock.write('STARTTLS\r\n')
    if ((await readSmtpReply(sock, timeoutMs)) !== 220) throw new Error('SMTP STARTTLS 被拒绝')
    return
  }
  const greet = await readLineFromSocket(sock, timeoutMs)
  if (!/^\* (OK|PREAUTH)/i.test(greet)) throw new Error('IMAP 服务器拒绝连接')
  sock.write('a001 STARTTLS\r\n')
  while (true) {
    const line = await readLineFromSocket(sock, timeoutMs)
    if (/^a001 OK/i.test(line)) return
    if (/^a001 (NO|BAD)/i.test(line)) throw new Error('IMAP STARTTLS 被拒绝')
  }
}

function verifyChainWithCa(chain: X509Certificate[], host: string, caCert: X509Certificate): boolean {
  if (!chain.length) return false
  const now = Date.now()
  const leaf = chain[0]
  const leafStart = Date.parse(leaf.validFrom)
  const leafEnd = Date.parse(leaf.validTo)
  if ((leafStart && now < leafStart) || (leafEnd && now > leafEnd)) return false
  if (leaf.fingerprint256 === caCert.fingerprint256) return true
  if (!leaf.checkHost(host)) return false
  // 沿链向上验证：任一节点由 caCert 签发即可证明链锚定在 caCert
  for (let i = 0; i < chain.length; i++) {
    const cur = chain[i]
    const s = Date.parse(cur.validFrom)
    const e = Date.parse(cur.validTo)
    if ((s && now < s) || (e && now > e)) return false
    if (cur.fingerprint256 === caCert.fingerprint256) return true
    if (cur.checkIssued(caCert) && cur.verify(caCert.publicKey)) return true
    if (i + 1 < chain.length) {
      const parent = chain[i + 1]
      if (!cur.checkIssued(parent) || !cur.verify(parent.publicKey)) return false
    }
  }
  return false
}

/**
 * 探测邮件服务器 TLS 证书链（仅读取证书与校验信任链，绝不发送任何账号凭据）。
 */
export async function inspectDesktopTlsPeer(
  appStore: Pick<AppStore, 'loadSecret'>,
  input: { host: string; port: number; secure: boolean; protocol?: 'imap' | 'smtp'; timeoutMs?: number }
): Promise<DesktopTlsInspectResult> {
  const host = (input.host || '').trim()
  const port = Number(input.port) || 993
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 8000, 2000), 15000)
  if (!host || port <= 0 || port > 65535) {
    return { systemTrusted: false, trustedByCustomCa: false, chain: [], error: '无效的主机或端口' }
  }

  let rawSock: net.Socket | null = null
  const activeTls: { current: tls.TLSSocket | null } = { current: null }
  try {
    rawSock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host, port })
      const timer = setTimeout(() => { s.destroy(); reject(new Error('连接超时')) }, timeoutMs)
      s.once('connect', () => { clearTimeout(timer); resolve(s) })
      s.once('error', err => { clearTimeout(timer); reject(err) })
    })

    if (!input.secure) {
      await upgradeStartTls(rawSock, input.protocol ?? 'imap', timeoutMs)
    }

    const peer = await new Promise<{ authorized: boolean; cert: tls.DetailedPeerCertificate }>((resolve, reject) => {
      const t = tls.connect({
        socket: rawSock!,
        servername: host,
        rejectUnauthorized: false
      })
      activeTls.current = t
      const timer = setTimeout(() => { t.destroy(); reject(new Error('TLS 探测超时')) }, timeoutMs)
      t.once('secureConnect', () => {
        clearTimeout(timer)
        const cert = t.getPeerCertificate(true)
        const authorized = t.authorized
        t.destroy()
        resolve({ authorized, cert })
      })
      t.once('error', err => { clearTimeout(timer); t.destroy(); reject(err) })
    })

    const chain: DesktopTlsCertInfo[] = []
    const x509Chain: X509Certificate[] = []
    const seen = new Set<string>()
    let cur: tls.DetailedPeerCertificate | undefined = peer.cert
    while (cur && cur.raw && Buffer.isBuffer(cur.raw)) {
      const sha256 = createHash('sha256').update(cur.raw).digest('hex')
      if (seen.has(sha256)) break
      seen.add(sha256)
      const x = new X509Certificate(cur.raw)
      x509Chain.push(x)
      chain.push({
        subject: displayNameOf(x.subject),
        issuer: displayNameOf(x.issuer),
        sha256,
        pem: normalizePemFromDer(x.raw),
        validFrom: Date.parse(x.validFrom) || 0,
        validTo: Date.parse(x.validTo) || 0,
        isCa: x.ca
      })
      cur = cur.issuerCertificate && cur.issuerCertificate !== cur ? cur.issuerCertificate : undefined
    }

    let trustedByCustomCa = false
    let matchedCaSha256: string | undefined
    if (!peer.authorized && x509Chain.length > 0) {
      for (const entry of eligibleCasForHost(appStore, host)) {
        try {
          const caCert = new X509Certificate(entry.pem)
          if (verifyChainWithCa(x509Chain, host, caCert)) {
            trustedByCustomCa = true
            matchedCaSha256 = entry.sha256
            break
          }
        } catch { /* ignore invalid entry */ }
      }
    }

    return {
      systemTrusted: peer.authorized,
      trustedByCustomCa,
      ...(matchedCaSha256 ? { matchedCaSha256 } : {}),
      chain
    }
  } catch (err) {
    return {
      systemTrusted: false,
      trustedByCustomCa: false,
      chain: [],
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    try { activeTls.current?.destroy() } catch { /* ignore */ }
    try { rawSock?.destroy() } catch { /* ignore */ }
  }
}
