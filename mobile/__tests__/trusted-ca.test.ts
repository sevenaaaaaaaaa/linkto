/**
 * 主密码保护的自定义 CA 白名单单测
 */

jest.mock('react-native-keychain', () => {
  const getStore = (): Map<string, string> => {
    const g = globalThis as unknown as { __caKv?: Map<string, string> }
    if (!g.__caKv) g.__caKv = new Map()
    return g.__caKv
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
  const m = new Map<string, string>()
  return {
    getItem: jest.fn(async (k: string) => m.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => { m.set(k, v) }),
    removeItem: jest.fn(async (k: string) => { m.delete(k) })
  }
})

import { Platform } from 'react-native'
import { setupMaster, burnAll, verifyMasterPassword } from '../src/security/guard'
import {
  addTrustedCa,
  formatFingerprint,
  listTrustedCas,
  parsePemCertificate,
  pickDisplayCert,
  removeTrustedCa,
  resolveTrustedCaForHost
} from '../src/security/trusted-ca'
import { linkToCore } from '../src/native/LinkToCore'

// 构造合法的 ASN.1 SEQUENCE 头部的模拟 DER 证书（用于单测 PEM 解析与 SHA-256 计算）
function makeFakePem(seed: number): string {
  const bytes = new Uint8Array(64)
  bytes[0] = 0x30
  bytes[1] = 0x3e
  for (let i = 2; i < bytes.length; i++) bytes[i] = (seed + i * 7) & 0xff
  const b64 = btoa(String.fromCharCode(...Array.from(bytes)))
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`
}

const SURGE_CA_PEM = makeFakePem(11)
const LEAF_PEM = makeFakePem(29)

beforeEach(async () => {
  const g = globalThis as unknown as { __caKv?: Map<string, string> }
  g.__caKv?.clear()
  jest.restoreAllMocks()
  await setupMaster('my-master-secret')
})

describe('PEM 解析与指纹格式化', () => {
  it('解析合法 PEM 并生成 64 位 SHA-256 指纹', () => {
    const parsed = parsePemCertificate(SURGE_CA_PEM)
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.pem).toContain('-----BEGIN CERTIFICATE-----')
    expect(formatFingerprint(parsed.sha256)).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })

  it('拒绝非法 PEM / 非 DER 内容', () => {
    expect(() => parsePemCertificate('not a pem')).toThrow(/无效的 PEM/)
    expect(() => parsePemCertificate('-----BEGIN CERTIFICATE-----\n!!!\n-----END CERTIFICATE-----')).toThrow(/Base64/)
    const nonDer = btoa('hello world this is definitely not a der x509 certificate!!')
    expect(() => parsePemCertificate(`-----BEGIN CERTIFICATE-----\n${nonDer}\n-----END CERTIFICATE-----`)).toThrow(/X\.509 DER/)
  })
})

describe('主密码门控的自定义 CA 存储', () => {
  it('verifyMasterPassword 正确区分真假主密码', async () => {
    expect(await verifyMasterPassword('my-master-secret')).toBe(true)
    expect(await verifyMasterPassword('wrong-password')).toBe(false)
    expect(await verifyMasterPassword('')).toBe(false)
  })

  it('主密码错误时拒绝写入自定义 CA', async () => {
    const res = await addTrustedCa('wrong-pass', { pem: SURGE_CA_PEM, label: 'Surge CA' })
    expect(res.ok).toBe(false)
    expect(await listTrustedCas()).toHaveLength(0)
  })

  it('主密码正确时保存 CA，重复添加自动去重并保留最新备注', async () => {
    const r1 = await addTrustedCa('my-master-secret', { pem: SURGE_CA_PEM, label: 'Surge CA', issuer: 'Surge Generated CA', isCa: true })
    expect(r1.ok).toBe(true)
    const r2 = await addTrustedCa('my-master-secret', { pem: SURGE_CA_PEM, label: 'Surge CA Updated', isCa: true })
    expect(r2.ok).toBe(true)
    const list = await listTrustedCas()
    expect(list).toHaveLength(1)
    expect(list[0].label).toBe('Surge CA Updated')
    expect(list[0].isCa).toBe(true)
  })

  it('非 CA 单主机证书重复添加不同主机时会合并 hosts', async () => {
    await addTrustedCa('my-master-secret', { pem: LEAF_PEM, isCa: false, hosts: ['imap.a.com'] })
    await addTrustedCa('my-master-secret', { pem: LEAF_PEM, isCa: false, hosts: ['imap.b.com'] })
    const list = await listTrustedCas()
    expect(list).toHaveLength(1)
    expect(list[0].hosts).toEqual(['imap.a.com', 'imap.b.com'])
  })

  it('支持单个移除与 burnAll 全量清除', async () => {
    const r = await addTrustedCa('my-master-secret', { pem: SURGE_CA_PEM, label: 'Surge CA' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(await removeTrustedCa(r.entry.id)).toHaveLength(0)

    await addTrustedCa('my-master-secret', { pem: SURGE_CA_PEM, label: 'Surge CA' })
    expect(await listTrustedCas()).toHaveLength(1)
    await burnAll('mitm')
    expect(await listTrustedCas()).toHaveLength(0)
  })
})

describe('原生探针匹配与证书展示选择', () => {
  it('pickDisplayCert 优先挑选证书链里的 CA 证书', () => {
    const leaf = { subject: 'imap.example.com', issuer: 'Surge CA', sha256: '1'.repeat(64), pem: LEAF_PEM, validFrom: 0, validTo: 0, isCa: false }
    const ca = { subject: 'Surge CA', issuer: 'Surge CA', sha256: '2'.repeat(64), pem: SURGE_CA_PEM, validFrom: 0, validTo: 0, isCa: true }
    expect(pickDisplayCert({ systemTrusted: false, trustedByCustomCa: false, chain: [leaf, ca] })).toEqual(ca)
    expect(pickDisplayCert({ systemTrusted: false, trustedByCustomCa: false, chain: [leaf] })).toEqual(leaf)
  })

  it('resolveTrustedCaForHost 只传递适用该主机的 PEM，并在命中后返回平台对应的固定 PEM', async () => {
    await addTrustedCa('my-master-secret', { pem: SURGE_CA_PEM, isCa: true, label: 'Surge CA' })
    await addTrustedCa('my-master-secret', { pem: LEAF_PEM, isCa: false, hosts: ['other.example.com'], label: 'Other Host' })

    const spy = jest.spyOn(linkToCore, 'inspectTlsPeer').mockResolvedValue({
      systemTrusted: false,
      trustedByCustomCa: true,
      matchedCaSha256: parsePemCertificate(SURGE_CA_PEM).sha256,
      matchedCaPem: SURGE_CA_PEM,
      leafPem: LEAF_PEM,
      chain: []
    })

    const res = await resolveTrustedCaForHost('imap.example.com', 993, 'none')
    expect(spy).toHaveBeenCalledWith('imap.example.com', 993, [parsePemCertificate(SURGE_CA_PEM).pem], 'none', 8000)
    expect(res.pinPem).toBe(Platform.OS === 'ios' ? LEAF_PEM : SURGE_CA_PEM)
  })
})
