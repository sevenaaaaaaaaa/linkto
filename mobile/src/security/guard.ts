import * as Keychain from 'react-native-keychain'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { sha256Hex } from './sha256'
import { linkToCore } from '../native/LinkToCore'

/**
 * 守卫：主密码 + 阶梯焚毁 + TLS 证书异常分级应对
 *
 * 主密码策略（阶梯式）：
 *  - 主密码错 1-4 次：立即失败
 *  - 错 5 次：锁定 15 分钟；之后每再错 5 次，锁定时间翻倍（15m → 30m → 60m…）
 *  - 累计错满 15 次：焚毁 —— 删除钥匙串主密钥/守卫/全部账户凭据 + 本地账户数据，物理不可恢复
 *  - 解锁成功：失败计数清零
 *
 * TLS 证书异常（疑似中间人）三档策略：
 *  - 'block'（默认）：安全熔断 —— 立即断连、阻止发送凭据，保留全部本地数据并提示
 *  - 'lock'：自动锁定 —— 立即断连并回到主密码解锁页，暂停同步，本地数据完好
 *  - 'burn'：极端即焚 —— 立即焚毁本地凭据与密文（代理 MITM / 公共 Wi-Fi 可能误触）
 *
 * 错误精细区分：
 *  - 'cert'：证书校验失败（自签/未知 CA/域名不匹配/过期/吊销等）→ 按上述策略处置
 *  - 'handshake'：传输层 TLS/SSL 握手中断（代理节点抖动、Fake-IP/网络重置等）→ 视为普通网络错误，不触发中间人策略
 *  - 'none'：其他网络/认证错误
 *
 * 存储结构（全部在系统钥匙串，受设备锁屏/安全隔区保护）：
 *  - linkto.master.key         主密钥（随机 32B b64）——焚毁后凭据失去保护伞
 *  - linkto.master.guard       守卫 { salt, verifier, fails, lockUntil, lockRound }
 *  - linkto.guard.mitm_policy  TLS 证书异常策略（'block' | 'lock' | 'burn'）
 *  - linkto.imap.<accId>       各账户 IMAP 凭据
 */

const KEY_SERVICE = 'linkto.master.key'
const GUARD_SERVICE = 'linkto.master.guard'
const MITM_POLICY_SERVICE = 'linkto.guard.mitm_policy'
const TRUSTED_CAS_SERVICE = 'linkto.guard.trusted_cas'
const ACCOUNTS_KEY = 'linkto.accounts.v1'

export type MitmPolicy = 'block' | 'lock' | 'burn'
export const DEFAULT_MITM_POLICY: MitmPolicy = 'block'

export interface MitmPolicyOption {
  id: MitmPolicy
  title: string
  summary: string
  detail: string
  dangerous?: boolean
}

export const MITM_POLICY_OPTIONS: readonly MitmPolicyOption[] = [
  {
    id: 'block',
    title: '安全熔断（推荐）',
    summary: '阻断连接并保留数据',
    detail: '证书异常时立即切断连接、绝不发送凭据，保留全部本地数据并弹窗提醒；适合日常使用 Surge / Clash。'
  },
  {
    id: 'lock',
    title: '自动锁定',
    summary: '断连并回到主密码锁屏',
    detail: '证书异常时立即断开全部连接并锁定应用，暂停同步；本地数据完好，切换安全网络后输主密码恢复。'
  },
  {
    id: 'burn',
    title: '极端即焚',
    summary: '立即销毁本机凭据与数据',
    detail: '证书异常时永久销毁钥匙串主密钥、账户凭据、保险箱与本地缓存；开启代理 MITM 或公共 Wi-Fi 认证页可能触发误焚。',
    dangerous: true
  }
] as const

export type TlsErrorKind = 'cert' | 'handshake' | 'none'

export const BURN_AT_FAILS = 15
const LOCK_EVERY = 5
const LOCK_BASE_MS = 15 * 60 * 1000

interface Guard {
  /** 验证器 KDF 版本：1 = 单轮 SHA-256（旧版），2 = PBKDF2-HMAC-SHA256 60k（原生，抗离线暴力） */
  v?: 1 | 2
  salt: string
  verifier: string
  fails: number
  lockUntil: number
  lockRound: number
}

async function keychainSet(service: string, value: string): Promise<void> {
  await Keychain.setGenericPassword('guard', value, { service })
}

async function keychainGet(service: string): Promise<string | null> {
  const r = await Keychain.getGenericPassword({ service })
  return r ? r.password : null
}

async function keychainDel(service: string): Promise<void> {
  await Keychain.resetGenericPassword({ service })
}

const PBKDF2_ITERS = 60_000

/** v1 验证器（旧版，JS 兼容迁移用） */
function verifierV1(salt: string, password: string): string {
  return sha256Hex(`${salt}||linkto-guard-v1||${password}`)
}

/** 按守卫版本推导验证器；v2 走原生 PBKDF2（无原生能力降级 v1） */
async function deriveVerifier(salt: string, password: string, version: 1 | 2): Promise<string> {
  if (version === 2) {
    const r = await linkToCore.pbkdf2Hex(password, salt, PBKDF2_ITERS)
    if (r !== null) return r
  }
  return verifierV1(salt, password)
}

/** 创建守卫记录：有原生能力 → v2（PBKDF2），否则 v1 */
async function makeGuard(password: string): Promise<Guard> {
  const salt = await linkToCore.randomB64(16)
  if (linkToCore.hasNative()) {
    const verifier = await linkToCore.pbkdf2Hex(password, salt, PBKDF2_ITERS)
    if (verifier !== null) return { v: 2, salt, verifier, fails: 0, lockUntil: 0, lockRound: 0 }
  }
  return { v: 1, salt, verifier: verifierV1(salt, password), fails: 0, lockUntil: 0, lockRound: 0 }
}

export type UnlockResult = 'ok' | 'wrong' | 'locked' | 'burned'

export interface GuardState {
  initialized: boolean
  lockedUntil: number
  fails: number
}

/** 查询守卫状态（决定首屏：设置主密码 / 解锁 / 已就绪） */
export async function guardState(): Promise<GuardState> {
  const raw = await keychainGet(GUARD_SERVICE)
  if (!raw) return { initialized: false, lockedUntil: 0, fails: 0 }
  try {
    const g = JSON.parse(raw) as Guard
    return { initialized: true, lockedUntil: g.lockUntil ?? 0, fails: g.fails ?? 0 }
  } catch {
    return { initialized: false, lockedUntil: 0, fails: 0 }
  }
}

/** 首次设置主密码（幂等：已初始化则拒绝） */
export async function setupMaster(password: string): Promise<string | null> {
  if (password.length < 4) return '主密码至少 4 位'
  const existing = await keychainGet(GUARD_SERVICE)
  if (existing) return '主密码已设置'
  const key = await linkToCore.randomB64(32)
  await keychainSet(KEY_SERVICE, key)
  await keychainSet(GUARD_SERVICE, JSON.stringify(await makeGuard(password)))
  return null
}

/**
 * 主密码解锁。返回：
 *  - 'ok'：解锁成功（失败计数清零）
 *  - 'wrong'：未达锁定线
 *  - 'locked'：已达 5 次线，处于锁定期（附 lockUntil）
 *  - 'burned'：累计满 15 次 → 已焚毁
 */
export async function unlock(password: string): Promise<{ result: UnlockResult; lockUntil?: number; remaining?: number }> {
  const raw = await keychainGet(GUARD_SERVICE)
  if (!raw) return { result: 'burned' }
  const g = JSON.parse(raw) as Guard
  const now = Date.now()
  if (g.lockUntil > now) return { result: 'locked', lockUntil: g.lockUntil, remaining: BURN_AT_FAILS - g.fails }

  const version: 1 | 2 = g.v ?? 1
  if ((await deriveVerifier(g.salt, password, version)) === g.verifier) {
    if (version === 1 && linkToCore.hasNative()) {
      // v1 → v2 无感升级：解锁成功即重推导 PBKDF2 验证器（盐不变）
      const verifier = await linkToCore.pbkdf2Hex(password, g.salt, PBKDF2_ITERS)
      if (verifier !== null) {
        await keychainSet(GUARD_SERVICE, JSON.stringify({ ...g, v: 2, verifier, fails: 0, lockUntil: 0, lockRound: 0 }))
        return { result: 'ok' }
      }
    }
    await keychainSet(GUARD_SERVICE, JSON.stringify({ ...g, fails: 0, lockUntil: 0, lockRound: 0 }))
    return { result: 'ok' }
  }

  const fails = g.fails + 1
  if (fails >= BURN_AT_FAILS) {
    await burnAll('password-attempts')
    return { result: 'burned' }
  }
  let lockUntil = 0
  let lockRound = g.lockRound ?? 0
  if (fails % LOCK_EVERY === 0) {
    lockRound++
    lockUntil = now + LOCK_BASE_MS * Math.pow(2, lockRound - 1)
  }
  await keychainSet(GUARD_SERVICE, JSON.stringify({ ...g, fails, lockUntil, lockRound }))
  if (lockUntil > now) return { result: 'locked', lockUntil, remaining: BURN_AT_FAILS - fails }
  return { result: 'wrong', remaining: BURN_AT_FAILS - fails }
}

/**
 * 校验主密码（用于高危安全操作授权，例如添加自定义受信任 CA）。
 * 锁定期或未初始化时返回 false。
 */
export async function verifyMasterPassword(password: string): Promise<boolean> {
  if (!password) return false
  const raw = await keychainGet(GUARD_SERVICE)
  if (!raw) return false
  try {
    const g = JSON.parse(raw) as Guard
    if ((g.lockUntil ?? 0) > Date.now()) return false
    const version: 1 | 2 = g.v ?? 1
    return (await deriveVerifier(g.salt, password, version)) === g.verifier
  } catch {
    return false
  }
}

/** 读取 TLS 证书异常应对策略（默认 'block' 安全熔断） */
export async function getMitmPolicy(): Promise<MitmPolicy> {
  try {
    const raw = await keychainGet(MITM_POLICY_SERVICE)
    if (raw === 'block' || raw === 'lock' || raw === 'burn') return raw
  } catch { /* 钥匙串读取异常时回退默认安全熔断 */ }
  return DEFAULT_MITM_POLICY
}

/** 保存 TLS 证书异常应对策略到系统钥匙串 */
export async function setMitmPolicy(policy: MitmPolicy): Promise<void> {
  await keychainSet(MITM_POLICY_SERVICE, policy)
}

/** 焚毁：主密钥 + 守卫 + 全部账户凭据 + 本地账户索引。物理不可恢复。 */
export async function burnAll(reason: string): Promise<void> {
  // 先读账户索引拿到全部凭据 service，再逐个删除
  try {
    const raw = await AsyncStorage.getItem(ACCOUNTS_KEY)
    const accounts = raw ? (JSON.parse(raw) as Array<{ id: string }>) : []
    for (const a of accounts) await keychainDel(`linkto.imap.${a.id}`)
  } catch { /* 索引损坏也要继续焚毁 */ }
  await keychainDel(KEY_SERVICE)
  await keychainDel(GUARD_SERVICE)
  await keychainDel(MITM_POLICY_SERVICE)
  await keychainDel(TRUSTED_CAS_SERVICE)
  await AsyncStorage.removeItem(ACCOUNTS_KEY)
  await AsyncStorage.removeItem('linkto.guard.notes')
  void reason
}

const CERT_ERROR_RE = new RegExp(
  [
    '(?:^|[^a-z])cert(?:ificate)?(?:[^a-z]|$)',
    'CertPathValidatorException',
    'CertificateException',
    'SSLPeerUnverifiedException',
    'self[\\s_-]?signed',
    'unknown[\\s_-]?ca',
    'untrusted[\\s_-]?(?:root|ca|issuer)',
    'trust\\s+anchor',
    'host\\s*name\\b.*\\b(?:mismatch|not\\s+verified|does\\s+not\\s+match)',
    'altname',
    'leaf\\s+signature',
    'pin(?:ning)?\\s+(?:verify|verification|mismatch|failed)',
    'SecTrust',
    '(?:OSStatus|error)\\s*-?(?:9807|9812|9813|9814|9815|9825|9829|9843)\\b',
    '证书(?:校验|验证)?(?:失败|无效|不可信|过期|不匹配|异常|错误|被吊销|自签)'
  ].join('|'),
  'i'
)

const HANDSHAKE_ERROR_RE = new RegExp(
  [
    '(?:^|[^a-z])(?:ssl|tls)(?:[^a-z]|$)',
    'SSLException',
    'TLSException',
    'OpenSSL',
    'handshake',
    'wrong[\\s_-]?version',
    'protocol\\s+version',
    'bad\\s+record\\s+mac',
    'decryption\\s+failed',
    'unexpected\\s+eof',
    '(?:OSStatus|error)\\s*-?(?:9800|9805|9806|9836)\\b'
  ].join('|'),
  'i'
)

/**
 * 精细区分 TLS 错误类型：
 *  - 'cert'：真正的证书校验/信任链/域名不匹配失败（疑似中间人或代理 MITM 拦截）
 *  - 'handshake'：传输层 TLS/SSL 握手中断（代理节点抖动、网络重置、协议协商失败等，非证书异常）
 *  - 'none'：其他网络、超时或认证错误
 */
export function classifyTlsError(message: string): TlsErrorKind {
  if (!message) return 'none'
  if (CERT_ERROR_RE.test(message)) return 'cert'
  if (HANDSHAKE_ERROR_RE.test(message)) return 'handshake'
  return 'none'
}

/**
 * 仅真正的证书校验失败（'cert'）才判定为疑似中间人；
 * 代理节点抖动或网络重置导致的握手中断（'handshake'）不视为中间人。
 */
export function isMitmError(message: string): boolean {
  return classifyTlsError(message) === 'cert'
}

/** 为 TLS 握手中断补充可读提示，避免用户误以为是账号密码错误或中间人攻击 */
export function formatTlsErrorMessage(message: string): string {
  const kind = classifyTlsError(message)
  if (kind === 'handshake') {
    return `TLS 握手中断（可能是代理节点或网络波动，未发送凭据）：${message}`
  }
  if (kind === 'cert') {
    return `TLS 证书校验失败（已阻止发送凭据）：${message}`
  }
  return message
}