/**
 * 邮件存储层三档中间人策略（block / lock / burn）与握手中断隔离测试
 */

jest.mock('react-native-keychain', () => {
  const getStore = (): Map<string, string> => {
    const g = globalThis as unknown as { __mitmKv?: Map<string, string> }
    if (!g.__mitmKv) g.__mitmKv = new Map()
    return g.__mitmKv
  }
  return {
    setGenericPassword: jest.fn(async (_u: string, v: string, opts: { service: string }) => {
      getStore().set(opts.service, v)
      return true
    }),
    getGenericPassword: jest.fn(async (opts: { service: string }) => {
      const v = getStore().get(opts.service)
      return v ? { username: 'u', password: v, service: opts.service } : false
    }),
    resetGenericPassword: jest.fn(async (opts: { service: string }) => {
      getStore().delete(opts.service)
      return true
    })
  }
})

jest.mock('@react-native-async-storage/async-storage', () => {
  const getMap = (): Map<string, string> => {
    const g = globalThis as unknown as { __mitmAs?: Map<string, string> }
    if (!g.__mitmAs) g.__mitmAs = new Map()
    return g.__mitmAs
  }
  return {
    getItem: jest.fn(async (k: string) => getMap().get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => { getMap().set(k, v) }),
    removeItem: jest.fn(async (k: string) => { getMap().delete(k) })
  }
})

let mockNextConnectError: Error | null = null
let mockAllowWithCa: string | null = null

jest.mock('react-native-tcp-socket', () => {
  const connectTLS = jest.fn((opts: { ca?: string }, cb: () => void) => {
    const handlers: Record<string, Array<(e?: unknown) => void>> = {}
    const shouldFail = !!mockNextConnectError && !(mockAllowWithCa && opts?.ca === mockAllowWithCa)
    const sock = {
      setTimeout: jest.fn(),
      destroy: jest.fn(),
      write: jest.fn((cmd: string) => {
        const tag = String(cmd).split(' ')[0]
        queueMicrotask(() => {
          const dataHandlers = handlers.data ?? []
          const reply = `${tag} OK done\r\n`
          for (const h of dataHandlers) h(reply)
        })
      }),
      removeListener: jest.fn(),
      on: jest.fn((ev: string, fn: (e?: unknown) => void) => {
        if (!handlers[ev]) handlers[ev] = []
        handlers[ev].push(fn)
        if (ev === 'error' && shouldFail) {
          const err = mockNextConnectError
          queueMicrotask(() => fn(err))
        }
        if (ev === 'data' && !shouldFail) {
          queueMicrotask(() => fn('* OK imap ready\r\n'))
        }
      })
    }
    if (!shouldFail) queueMicrotask(() => cb())
    return sock
  })
  return {
    __esModule: true,
    default: { connectTLS, createConnection: connectTLS },
    connectTLS,
    createConnection: connectTLS
  }
})

import * as Keychain from 'react-native-keychain'
import { Platform } from 'react-native'
import { useMail } from '../src/store/mail'
import { setupMaster } from '../src/security/guard'
import { linkToCore } from '../src/native/LinkToCore'

const draft = {
  email: 'alice@example.com',
  pass: 'secret',
  host: 'imap.example.com',
  port: '993',
  secure: true,
  smtpHost: 'smtp.example.com',
  smtpPort: '465',
  smtpSecure: true
}

beforeEach(async () => {
  const g = globalThis as unknown as { __mitmKv?: Map<string, string>; __mitmAs?: Map<string, string> }
  g.__mitmKv?.clear()
  g.__mitmAs?.clear()
  mockNextConnectError = null
  mockAllowWithCa = null
  jest.restoreAllMocks()
  jest.clearAllMocks()
  await setupMaster('master-pass')
  await Keychain.setGenericPassword('alice@example.com', 'secret', { service: 'linkto.imap.acc-1' })
  useMail.setState({
    guard: 'ready',
    burnReason: '',
    lockNotice: '',
    securityAlert: null,
    mitmPolicy: 'block',
    accounts: [{
      id: 'acc-1',
      email: 'alice@example.com',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpSecure: true,
      color: '#006265'
    }],
    messages: [],
    compose: null,
    composeError: ''
  })
})

describe('三档中间人策略执行行为', () => {
  it('默认安全熔断（block）：证书校验失败阻断连接、设置告警，不焚毁不锁屏', async () => {
    mockNextConnectError = new Error('self signed certificate in certificate chain')
    const err = await useMail.getState().saveAccount(draft)
    expect(err).toContain('TLS 证书校验失败')
    const state = useMail.getState()
    expect(state.guard).toBe('ready')
    expect(state.burnReason).toBe('')
    expect(state.securityAlert).not.toBeNull()
    expect(state.securityAlert?.host).toBe('imap.example.com')
    expect(state.securityAlert?.protocol).toBe('IMAP')
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.guard' })).not.toBe(false)
    expect(await Keychain.getGenericPassword({ service: 'linkto.imap.acc-1' })).not.toBe(false)
  })

  it('自动锁定（lock）：证书校验失败回到锁屏并附提示，本地凭据完好', async () => {
    await useMail.getState().setMitmPolicy('lock')
    mockNextConnectError = new Error('certificate verify failed')
    await useMail.getState().saveAccount(draft)
    const state = useMail.getState()
    expect(state.guard).toBe('locked')
    expect(state.burnReason).toBe('')
    expect(state.lockNotice).toContain('imap.example.com:993')
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.guard' })).not.toBe(false)
    expect(await Keychain.getGenericPassword({ service: 'linkto.imap.acc-1' })).not.toBe(false)
  })

  it('极端即焚（burn）：证书校验失败销毁全部本地凭据与主密钥', async () => {
    await useMail.getState().setMitmPolicy('burn')
    mockNextConnectError = new Error('unable to get local issuer certificate')
    await useMail.getState().saveAccount(draft)
    const state = useMail.getState()
    expect(state.guard).toBe('burned')
    expect(state.burnReason).toContain('本地数据已焚毁')
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.guard' })).toBe(false)
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.key' })).toBe(false)
  })

  it('即使开启极端即焚，代理节点抽风导致的 SSL handshake failed 也不会误焚或误锁', async () => {
    await useMail.getState().setMitmPolicy('burn')
    mockNextConnectError = new Error('SSL handshake failed')
    const err = await useMail.getState().saveAccount(draft)
    expect(err).toContain('TLS 握手中断')
    const state = useMail.getState()
    expect(state.guard).toBe('ready')
    expect(state.securityAlert).toBeNull()
    expect(state.burnReason).toBe('')
    expect(await Keychain.getGenericPassword({ service: 'linkto.master.guard' })).not.toBe(false)
  })

  it('SMTP 发信遇到证书校验失败同样触发熔断且不发送凭据', async () => {
    mockNextConnectError = new Error('ERR_TLS_CERT_ALTNAME_INVALID')
    useMail.setState({
      compose: { accountId: 'acc-1', to: 'bob@example.com', cc: '', subject: 'hi', body: 'test' }
    })
    await useMail.getState().sendCompose()
    const state = useMail.getState()
    expect(state.guard).toBe('ready')
    expect(state.securityAlert?.protocol).toBe('SMTP')
    expect(state.securityAlert?.host).toBe('smtp.example.com')
    expect(state.composeError).toContain('TLS 证书校验失败')
  })

  it('命中主密码白名单里的自定义 CA 时，自动使用固定证书重连成功，不触发告警或焚毁', async () => {
    const bytes = new Uint8Array(64)
    bytes[0] = 0x30
    bytes[1] = 0x3e
    for (let i = 2; i < 64; i++) bytes[i] = (i * 13) & 0xff
    const surgeCaPem = `-----BEGIN CERTIFICATE-----\n${btoa(String.fromCharCode(...Array.from(bytes)))}\n-----END CERTIFICATE-----`
    bytes[5] = 0x99
    const leafPem = `-----BEGIN CERTIFICATE-----\n${btoa(String.fromCharCode(...Array.from(bytes)))}\n-----END CERTIFICATE-----`

    expect(await useMail.getState().trustCaWithPassword('master-pass', { pem: surgeCaPem, label: 'Surge CA', isCa: true })).toBeNull()

    jest.spyOn(linkToCore, 'inspectTlsPeer').mockResolvedValue({
      systemTrusted: false,
      trustedByCustomCa: true,
      matchedCaSha256: 'a'.repeat(64),
      matchedCaPem: surgeCaPem,
      leafPem,
      chain: [{ subject: 'imap.example.com', issuer: 'Surge CA', sha256: 'b'.repeat(64), pem: leafPem, validFrom: 0, validTo: 0, isCa: false }]
    })

    mockNextConnectError = new Error('self signed certificate in certificate chain')
    mockAllowWithCa = Platform.OS === 'ios' ? leafPem : surgeCaPem

    const err = await useMail.getState().saveAccount(draft)
    expect(err).toBeNull()
    const state = useMail.getState()
    expect(state.guard).toBe('ready')
    expect(state.securityAlert).toBeNull()
  })

  it('未命中白名单时，告警横幅携带原生探针读出的证书颁发者与 SHA-256 指纹', async () => {
    const bytes = new Uint8Array(64)
    bytes[0] = 0x30
    bytes[1] = 0x3e
    const caPem = `-----BEGIN CERTIFICATE-----\n${btoa(String.fromCharCode(...Array.from(bytes)))}\n-----END CERTIFICATE-----`
    jest.spyOn(linkToCore, 'inspectTlsPeer').mockResolvedValue({
      systemTrusted: false,
      trustedByCustomCa: false,
      leafPem: caPem,
      chain: [
        { subject: 'imap.example.com', issuer: 'Surge Generated CA', sha256: '1'.repeat(64), pem: caPem, validFrom: 0, validTo: 0, isCa: false },
        { subject: 'Surge Generated CA', issuer: 'Surge Generated CA', sha256: '2'.repeat(64), pem: caPem, validFrom: 0, validTo: 0, isCa: true }
      ]
    })

    mockNextConnectError = new Error('self signed certificate in certificate chain')
    await useMail.getState().saveAccount(draft)
    const alert = useMail.getState().securityAlert
    expect(alert?.peerCert?.issuer).toBe('Surge Generated CA')
    expect(alert?.peerCert?.sha256).toBe('2'.repeat(64))
    expect(alert?.peerCert?.isCa).toBe(true)
  })
})
