import { Platform } from 'react-native'
import * as Keychain from 'react-native-keychain'
import { linkToCore, type TlsCertInfo, type TlsInspectResult } from '../native/LinkToCore'
import { sha256Bytes } from './sha256'
import { verifyMasterPassword } from './guard'

/**
 * 受信任的自定义 CA / 证书白名单（存系统钥匙串，写入必须通过主密码验证）。
 *
 * 适用场景：
 *  - 用户主动开启 Surge / Clash / Charles MITM 并希望放行自己的根 CA
 *  - 公司内网 / 自建邮局使用私有自签 CA
 *
 * 安全边界：
 *  - 仅放行通过主密码明确授权的 CA 或单主机证书，陌生中间人依然会被拦截
 *  - 连接前由原生层校验证书签名链、有效期与主机名（SAN/CN），绝不使用 rejectUnauthorized=false
 *  - 触发 burnAll 时随主密钥一并清除
 */

const TRUSTED_CAS_SERVICE = 'linkto.guard.trusted_cas'

export interface TrustedCaEntry {
  id: string
  label: string
  sha256: string
  pem: string
  subject: string
  issuer: string
  isCa: boolean
  /** 非 CA 叶证书时限定适用的主机名列表（小写） */
  hosts?: string[]
  addedAt: number
}

export interface AddTrustedCaInput {
  pem: string
  label?: string
  subject?: string
  issuer?: string
  isCa?: boolean
  hosts?: string[]
}

export function formatFingerprint(sha256: string): string {
  const clean = sha256.replace(/[^0-9a-f]/gi, '').toUpperCase()
  const pairs = clean.match(/.{1,2}/g)
  return pairs ? pairs.join(':') : clean
}

export function parsePemCertificate(rawPem: string): { pem: string; sha256: string; derLength: number } {
  const match = rawPem.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/)
  if (!match) {
    throw new Error('无效的 PEM 证书格式（需要包含 -----BEGIN CERTIFICATE----- 与 -----END CERTIFICATE-----）')
  }
  const b64 = match[1].replace(/\s+/g, '')
  if (!b64 || b64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(b64)) {
    throw new Error('证书 Base64 内容损坏，请确认完整粘贴')
  }
  let bin: string
  try {
    bin = atob(b64)
  } catch {
    throw new Error('证书 Base64 解码失败')
  }
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  if (bytes.length < 32 || bytes[0] !== 0x30) {
    throw new Error('证书不是有效的 X.509 DER 结构')
  }
  const sha256 = sha256Bytes(bytes)
  const wrapped = b64.match(/.{1,64}/g)?.join('\n') ?? b64
  const pem = `-----BEGIN CERTIFICATE-----\n${wrapped}\n-----END CERTIFICATE-----`
  return { pem, sha256, derLength: bytes.length }
}

async function saveTrustedCas(entries: TrustedCaEntry[]): Promise<void> {
  if (!entries.length) {
    await Keychain.resetGenericPassword({ service: TRUSTED_CAS_SERVICE })
    return
  }
  await Keychain.setGenericPassword('trusted_cas', JSON.stringify(entries), { service: TRUSTED_CAS_SERVICE })
}

export async function listTrustedCas(): Promise<TrustedCaEntry[]> {
  try {
    const r = await Keychain.getGenericPassword({ service: TRUSTED_CAS_SERVICE })
    if (!r || !r.password) return []
    const parsed = JSON.parse(r.password) as TrustedCaEntry[]
    if (!Array.isArray(parsed)) return []
    return parsed.filter(e => e && typeof e.sha256 === 'string' && typeof e.pem === 'string')
  } catch {
    return []
  }
}

export async function addTrustedCa(
  masterPassword: string,
  input: AddTrustedCaInput
): Promise<{ ok: true; entry: TrustedCaEntry; entries: TrustedCaEntry[] } | { ok: false; error: string }> {
  const authed = await verifyMasterPassword(masterPassword)
  if (!authed) {
    return { ok: false, error: '主密码错误，未添加信任证书' }
  }
  let parsed: { pem: string; sha256: string; derLength: number }
  try {
    parsed = parsePemCertificate(input.pem)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }

  const current = await listTrustedCas()
  const isCa = input.isCa ?? true
  const normHosts = !isCa && input.hosts?.length
    ? [...new Set(input.hosts.map(h => h.trim().toLowerCase()).filter(Boolean))]
    : undefined

  const existing = current.find(e => e.sha256 === parsed.sha256)
  if (existing) {
    const mergedHosts = existing.isCa || isCa
      ? undefined
      : [...new Set([...(existing.hosts ?? []), ...(normHosts ?? [])])]
    const updated: TrustedCaEntry = {
      ...existing,
      label: input.label?.trim() || existing.label,
      isCa: existing.isCa || isCa,
      ...(mergedHosts ? { hosts: mergedHosts } : { hosts: undefined })
    }
    const next = current.map(e => (e.id === existing.id ? updated : e))
    await saveTrustedCas(next)
    return { ok: true, entry: updated, entries: next }
  }

  const entry: TrustedCaEntry = {
    id: 'ca-' + parsed.sha256.slice(0, 12),
    label: input.label?.trim() || input.issuer?.trim() || input.subject?.trim() || (isCa ? '自定义 CA' : '自定义证书'),
    sha256: parsed.sha256,
    pem: parsed.pem,
    subject: input.subject?.trim() || '',
    issuer: input.issuer?.trim() || '',
    isCa,
    ...(normHosts ? { hosts: normHosts } : {}),
    addedAt: Date.now()
  }
  const next = [entry, ...current]
  await saveTrustedCas(next)
  return { ok: true, entry, entries: next }
}

export async function removeTrustedCa(id: string): Promise<TrustedCaEntry[]> {
  const next = (await listTrustedCas()).filter(e => e.id !== id)
  await saveTrustedCas(next)
  return next
}

export async function clearTrustedCas(): Promise<void> {
  await Keychain.resetGenericPassword({ service: TRUSTED_CAS_SERVICE })
}

export function pickDisplayCert(inspect: TlsInspectResult | null): TlsCertInfo | null {
  if (!inspect?.chain?.length) return null
  // 若代理在握手链里下发了 CA 证书，优先展示该 CA 供用户一次信任
  const caInChain = [...inspect.chain].reverse().find(c => c.isCa)
  return caInChain ?? inspect.chain[0]
}

/**
 * 在系统 TLS 证书校验失败后调用：
 * 1) 经原生层探针读取实际服务端证书链，并用主密码白名单里的受信任 CA 进行完整验证（签名链+有效期+主机名）
 * 2) 若命中受信任白名单，返回供 react-native-tcp-socket 精确固定的 PEM（iOS 固定叶证书，Android 固定匹配 CA）
 * 3) 若未命中，返回 inspect 供熔断告警展示真实颁发者与 SHA-256 指纹
 */
export async function resolveTrustedCaForHost(
  host: string,
  port: number,
  startTls: 'none' | 'smtp' = 'none'
): Promise<{ pinPem: string | null; inspect: TlsInspectResult | null }> {
  const all = await listTrustedCas()
  const lowerHost = host.toLowerCase()
  const eligible = all.filter(e => e.isCa || !e.hosts?.length || e.hosts.includes(lowerHost))
  const inspect = await linkToCore.inspectTlsPeer(host, port, eligible.map(e => e.pem), startTls, 8000).catch(() => null)
  if (!inspect) return { pinPem: null, inspect: null }
  if (inspect.trustedByCustomCa) {
    const pinPem = Platform.OS === 'ios'
      ? (inspect.leafPem ?? inspect.matchedCaPem ?? null)
      : (inspect.matchedCaPem ?? inspect.leafPem ?? null)
    return { pinPem, inspect }
  }
  return { pinPem: null, inspect }
}
