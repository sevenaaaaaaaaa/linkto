/**
 * 守卫阶梯逻辑单测（内存 Keychain 模拟）
 *
 * 策略：错 1-4 次立即失败；错 5 次锁定 15 分钟（每 5 次翻倍）；累计 15 次焚毁。
 */

// ---- react-native-keychain 内存模拟（惰性共享 Map，规避 jest.mock 提升） ----
jest.mock('react-native-keychain', () => {
  const getStore = (): Map<string, string> => {
    const g = globalThis as unknown as { __guardKv?: Map<string, string> }
    if (!g.__guardKv) g.__guardKv = new Map()
    return g.__guardKv
  }
  return {
    setGenericPassword: jest.fn(async (_u: string, v: string, opts: { service: string }) => {
      getStore().set(opts.service, v)
      return true
    }),
    getGenericPassword: jest.fn(async (opts: { service: string }) => {
      const v = getStore().get(opts.service)
      return v ? { username: 'guard', password: v, service: opts.service } : false
    }),
    resetGenericPassword: jest.fn(async (opts: { service: string }) => {
      getStore().delete(opts.service)
      return true
    })
  }
})

jest.mock('@react-native-async-storage/async-storage', () => {
  const m = new Map<string, string>()
  return {
    getItem: jest.fn(async (k: string) => m.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => {
      m.set(k, v)
    }),
    removeItem: jest.fn(async (k: string) => {
      m.delete(k)
    })
  }
})

import * as Keychain from 'react-native-keychain'
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  setupMaster,
  unlock,
  burnAll,
  guardState,
  isMitmError,
  classifyTlsError,
  formatTlsErrorMessage,
  getMitmPolicy,
  setMitmPolicy,
  DEFAULT_MITM_POLICY,
  BURN_AT_FAILS
} from '../src/security/guard'

const asJest = AsyncStorage as unknown as { getItem: (k: string) => Promise<string | null>; setItem: (k: string, v: string) => Promise<void> }

beforeEach(async () => {
  const g = globalThis as unknown as { __guardKv?: Map<string, string> }
  if (g.__guardKv) g.__guardKv.clear()
  jest.clearAllMocks()
  await asJest.setItem('linkto.accounts.v1', JSON.stringify([{ id: 'acc-1', email: 'a@b.c', host: 'h', port: 993, secure: true }]))
  await Keychain.setGenericPassword('u', 'p', { service: 'linkto.imap.acc-1' })
})

describe('守卫阶梯焚毁', () => {
  it('设置后正确密码解锁成功', async () => {
    expect(await setupMaster('hunter2')).toBeNull()
    const r = await unlock('hunter2')
    expect(r.result).toBe('ok')
  })

  it('错 1-4 次只报错不锁定', async () => {
    await setupMaster('hunter2')
    for (let i = 0; i < 4; i++) {
      const r = await unlock('wrong')
      expect(r.result).toBe('wrong')
    }
    const gs = await guardState()
    expect(gs.fails).toBe(4)
    expect(gs.lockedUntil).toBe(0)
  })

  it('错 5 次触发 15 分钟锁定', async () => {
    await setupMaster('hunter2')
    const before = Date.now()
    for (let i = 0; i < 5; i++) await unlock('wrong')
    const gs = await guardState()
    expect(gs.lockedUntil).toBeGreaterThanOrEqual(before + 15 * 60 * 1000)
    // 锁定期内即使密码正确也拒绝
    const r = await unlock('hunter2')
    expect(r.result).toBe('locked')
  })

  it('第二轮锁定翻倍至 30 分钟（第 10 次）', async () => {
    await setupMaster('hunter2')
    for (let i = 0; i < 5; i++) await unlock('wrong') // 第 5 次 → 锁 15 分钟
    // 快进锁定结束
    const g = JSON.parse(((await Keychain.getGenericPassword({ service: 'linkto.master.guard' })) as { password: string }).password)
    g.lockUntil = Date.now() - 1
    await Keychain.setGenericPassword('u', JSON.stringify(g), { service: 'linkto.master.guard' })
    for (let i = 0; i < 4; i++) await unlock('wrong') // 第 6-9 次
    await unlock('wrong') // 第 10 次 → 第二档 30 分钟
    const gs = await guardState()
    expect(gs.lockedUntil).toBeGreaterThan(Date.now() + 29 * 60 * 1000)
  })

  it(`累计 ${BURN_AT_FAILS} 次焚毁：凭据/主密钥/守卫全部消失`, async () => {
    await setupMaster('hunter2')
    let last
    for (let i = 0; i < BURN_AT_FAILS; i++) {
      const g = await guardState()
      if (g.lockedUntil > Date.now()) {
        // 手动解锁快进（模拟等待锁定结束）
        const gr = JSON.parse(((await Keychain.getGenericPassword({ service: 'linkto.master.guard' })) as { password: string }).password)
        gr.lockUntil = 0
        await Keychain.setGenericPassword('u', JSON.stringify(gr), { service: 'linkto.master.guard' })
      }
      last = await unlock('wrong')
    }
    expect(last!.result).toBe('burned')
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.key' })).toBe(false)
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.guard' })).toBe(false)
    expect(await Keychain.getGenericPassword({ service: 'linkto.imap.acc-1' })).toBe(false)
    expect(await asJest.getItem('linkto.accounts.v1')).toBeNull()
  })

  it('burnAll 可独立执行（中间人触发路径）', async () => {
    await setupMaster('hunter2')
    await burnAll('mitm')
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.guard' })).toBe(false)
    expect(await asJest.getItem('linkto.accounts.v1')).toBeNull()
  })
})

describe('TLS 错误精细区分与中间人判定', () => {
  it('真正的证书校验失败判定为 cert / MITM', () => {
    const cases = [
      '连接失败：certificate verify failed',
      '连接失败：self signed certificate',
      '连接失败：self-signed certificate in certificate chain',
      '连接失败：unable to get local issuer certificate',
      '连接失败：java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.',
      '连接失败：javax.net.ssl.SSLPeerUnverifiedException: Hostname imap.gmail.com not verified',
      '连接失败：ERR_TLS_CERT_ALTNAME_INVALID',
      '连接失败：tlsv1 alert unknown ca',
      '连接失败：OSStatus -9813',
      '连接失败：SSL handshake failed: certificate verify failed',
      'SMTP 连接失败：unable to verify the first certificate'
    ]
    for (const msg of cases) {
      expect(classifyTlsError(msg)).toBe('cert')
      expect(isMitmError(msg)).toBe(true)
    }
  })

  it('代理节点抖动/网络重置导致的握手中断归类为 handshake，不误判为中间人', () => {
    const cases = [
      '连接失败：SSL handshake failed',
      '连接失败：TLS handshake timeout',
      '连接失败：SSL_ERROR_SYSCALL: Connection reset by peer',
      '连接失败：WRONG_VERSION_NUMBER',
      '连接失败：SSLException: Read error',
      '连接失败：OSStatus -9806'
    ]
    for (const msg of cases) {
      expect(classifyTlsError(msg)).toBe('handshake')
      expect(isMitmError(msg)).toBe(false)
    }
  })

  it('普通网络/认证/协议错误归类为 none，不误判', () => {
    const cases = [
      '连接超时',
      '连接失败：ECONNREFUSED',
      '登录失败：AUTHENTICATIONFAILED',
      '响应超时',
      'SMTP 加密连接验证失败',
      'certain unknown error'
    ]
    for (const msg of cases) {
      expect(classifyTlsError(msg)).toBe('none')
      expect(isMitmError(msg)).toBe(false)
    }
  })

  it('formatTlsErrorMessage 为握手中断和证书异常补充中文说明', () => {
    expect(formatTlsErrorMessage('连接失败：SSL handshake failed')).toContain('TLS 握手中断')
    expect(formatTlsErrorMessage('连接失败：self signed certificate')).toContain('TLS 证书校验失败')
    expect(formatTlsErrorMessage('连接超时')).toBe('连接超时')
  })
})

describe('三档中间人应对策略持久化', () => {
  it('默认策略为 block（安全熔断）', async () => {
    expect(DEFAULT_MITM_POLICY).toBe('block')
    expect(await getMitmPolicy()).toBe('block')
  })

  it('支持在 block / lock / burn 之间切换并持久化', async () => {
    await setMitmPolicy('lock')
    expect(await getMitmPolicy()).toBe('lock')
    await setMitmPolicy('burn')
    expect(await getMitmPolicy()).toBe('burn')
    await setMitmPolicy('block')
    expect(await getMitmPolicy()).toBe('block')
  })

  it('钥匙串含非法值时安全回退默认 block', async () => {
    await Keychain.setGenericPassword('guard', 'invalid-value', { service: 'linkto.guard.mitm_policy' })
    expect(await getMitmPolicy()).toBe('block')
  })

  it('burnAll 后策略重置回默认 block', async () => {
    await setupMaster('hunter2')
    await setMitmPolicy('burn')
    await burnAll('mitm')
    expect(await getMitmPolicy()).toBe('block')
  })
})