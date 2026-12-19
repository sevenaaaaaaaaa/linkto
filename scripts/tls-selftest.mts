import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tls from 'node:tls'
import { classifyTlsError, classifyAccountError } from '../src/shared/errors.ts'
import {
  addTrustedCa,
  buildMailTlsOptions,
  inspectDesktopTlsPeer,
  isLocalhostHost,
  listTrustedCas,
  parseDesktopPem,
  removeTrustedCa
} from '../src/main/mail/tls.ts'

function memoryStore() {
  const map = new Map<string, string>()
  return {
    loadSecret: (k: string) => map.get(k) ?? '',
    saveSecret: (k: string, v: string) => { map.set(k, v) },
    deleteSecret: (k: string) => { map.delete(k) }
  }
}

let passed = 0
async function ok(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    passed++
    console.log('  ok  ' + name)
  } catch (e) {
    console.error('FAIL  ' + name)
    throw e
  }
}

console.log('desktop tls selftest')

await ok('精细区分 TLS 证书错误与传输层握手中断', () => {
  assert.equal(classifyTlsError('self signed certificate in certificate chain'), 'cert')
  assert.equal(classifyTlsError('DEPTH_ZERO_SELF_SIGNED_CERT'), 'cert')
  assert.equal(classifyTlsError('ERR_TLS_CERT_ALTNAME_INVALID'), 'cert')
  assert.equal(classifyTlsError('unable to verify the first certificate'), 'cert')
  assert.equal(classifyTlsError('SSL handshake failed'), 'handshake')
  assert.equal(classifyTlsError('WRONG_VERSION_NUMBER'), 'handshake')
  assert.equal(classifyTlsError('TLS handshake timeout'), 'handshake')
  assert.equal(classifyTlsError('ECONNREFUSED'), 'none')
  assert.equal(classifyTlsError('AUTHENTICATIONFAILED'), 'none')
  assert.equal(classifyAccountError('TLS 证书校验失败'), 'tls')
})

await ok('本机回环豁免（Proton Bridge）与远程严格校验', () => {
  const store = memoryStore()
  assert.equal(isLocalhostHost('127.0.0.1'), true)
  assert.equal(isLocalhostHost('localhost'), true)
  assert.equal(isLocalhostHost('::1'), true)
  assert.equal(isLocalhostHost('imap.gmail.com'), false)

  assert.equal(buildMailTlsOptions(store, '127.0.0.1').rejectUnauthorized, false)
  assert.equal(buildMailTlsOptions(store, 'imap.gmail.com').rejectUnauthorized, true)
  assert.equal(buildMailTlsOptions(store, 'imap.gmail.com').servername, 'imap.gmail.com')
})

const dir = mkdtempSync(join(tmpdir(), 'linkto-tls-test-'))
try {
  const keyPath = join(dir, 'ca.key')
  const certPath = join(dir, 'ca.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '2', '-subj', '/CN=LinkTo Test Surge CA/O=LinkTo Test',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
  ], { stdio: 'ignore' })
  const pem = readFileSync(certPath, 'utf8')
  const key = readFileSync(keyPath, 'utf8')

  await ok('PEM 解析、去重、移除与 TLS CA 合并', () => {
    const store = memoryStore()
    const parsed = parseDesktopPem(pem)
    assert.match(parsed.sha256, /^[0-9a-f]{64}$/)
    assert.equal(parsed.isCa, true)
    assert.equal(parsed.issuer, 'LinkTo Test Surge CA')

    const r1 = addTrustedCa(store, { pem, label: 'Surge CA' })
    assert.equal(r1.ok, true)
    assert.equal(listTrustedCas(store).length, 1)

    const r2 = addTrustedCa(store, { pem, label: 'Surge CA 2' })
    assert.equal(r2.ok, true)
    assert.equal(listTrustedCas(store).length, 1)
    assert.equal(listTrustedCas(store)[0].label, 'Surge CA 2')

    const opts = buildMailTlsOptions(store, 'imap.example.com')
    assert.equal(opts.rejectUnauthorized, true)
    assert.ok(Array.isArray(opts.ca) && opts.ca.length > tls.rootCertificates.length)

    assert.equal(removeTrustedCa(store, listTrustedCas(store)[0].id).length, 0)
  })

  await ok('真实 TLS 探针：未入白名单拦截、加入自定义 CA 后校验通过', async () => {
    const store = memoryStore()
    const server = tls.createServer({ key, cert: pem }, sock => { sock.end() })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    try {
      const r1 = await inspectDesktopTlsPeer(store, { host: 'localhost', port: addr.port, secure: true })
      assert.equal(r1.systemTrusted, false)
      assert.equal(r1.trustedByCustomCa, false)
      assert.equal(r1.chain.length, 1)
      assert.equal(r1.chain[0].issuer, 'LinkTo Test Surge CA')

      const added = addTrustedCa(store, { pem: r1.chain[0].pem, label: 'My Surge CA' })
      assert.equal(added.ok, true)

      const r2 = await inspectDesktopTlsPeer(store, { host: 'localhost', port: addr.port, secure: true })
      assert.equal(r2.systemTrusted, false)
      assert.equal(r2.trustedByCustomCa, true)
      assert.equal(r2.matchedCaSha256, r1.chain[0].sha256)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('\n' + passed + ' desktop tls groups passed')
