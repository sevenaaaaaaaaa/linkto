#!/usr/bin/env node
/**
 * OpenFlow Platform v3 连接器自测（connector-linkto）：
 * 验证 linkto://connect 深链解析 → 60s 配对码兑换 PAT → 拉取收件队列 → 读取签名预览 → 批准发布/退回/确认 → 401 吊销处理。
 * 跑：node --no-warnings --experimental-strip-types scripts/openflow-connector-selftest.mts
 */
import http from 'node:http'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fetchOpenFlowInbox,
  fetchOpenFlowPreview,
  OpenFlowLinkStore,
  parseOpenFlowDeepLink,
  redeemOpenFlowPairing,
  submitOpenFlowAction
} from '../src/main/connectors/openflow-client.ts'

let failed = 0
const check = (name: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) {
    failed++
    console.error(`✗ ${name}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  } else {
    console.log(`✓ ${name}`)
  }
}

// 1. 深链解析
const parsed = parseOpenFlowDeepLink('linkto://connect?site=https%3A%2F%2Fnownexts.com%2F&code=ofp_abc123456789')
check('解析 linkto://connect 深链', parsed, { siteUrl: 'https://nownexts.com', code: 'ofp_abc123456789' })
check('拒绝非法协议深链', parseOpenFlowDeepLink('https://nownexts.com/?code=ofp_abc123456789'), null)
check('拒绝非 ofp_ 配对码', parseOpenFlowDeepLink('linkto://connect?site=https://nownexts.com&code=bad_123'), null)

// 2. 起本地 Mock OpenFlow 服务端跑全链路
let revoked = false
const notices = [
  {
    id: 'ntf_001',
    kind: 'publish_approval',
    title: '待发布审阅：OpenFlow Platform v3 发布说明',
    summary: '涵盖 9 件产品连接器统一协议与安全闸门。',
    target_type: 'article',
    target_id: 'art_20261209',
    preview_html: '<h1>OpenFlow Platform v3</h1><p>正文预览</p>',
    preview_url: '',
    status: 'pending',
    created_at: '2026-12-09T00:00:00Z'
  }
]

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const chunks: Buffer[] = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const body = bodyText ? JSON.parse(bodyText) : {}
    const auth = String(req.headers.authorization || '')

    const send = (code: number, obj: unknown) => {
      const payload = JSON.stringify(obj)
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(payload)
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/pair/redeem') {
      if (body.code !== 'ofp_linkto_pair_9988') {
        return send(401, { ok: false, error: '配对码无效' })
      }
      return send(200, {
        ok: true,
        data: {
          ok: true,
          token: 'ofc_linkto_pat_secret_12345',
          token_id: 'tok_lt01',
          scopes: ['notify.read', 'publish.approve'],
          actor: { actor_type: 'admin', id: 'admin:seveno', role: 'admin' }
        }
      })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/inbox') {
      if (revoked || auth !== 'Bearer ofc_linkto_pat_secret_12345') {
        return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      }
      const st = url.searchParams.get('status') || 'pending'
      const filtered = st === 'all' ? notices : notices.filter(n => n.status === st)
      return send(200, { ok: true, data: { items: filtered, total: filtered.length } })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/preview/ntf_001') {
      if (url.searchParams.get('sig') !== 'valid_hmac_sig') {
        return send(403, { ok: false, error: '预览链接无效或已过期' })
      }
      const n = notices[0]
      return send(200, {
        ok: true,
        data: {
          id: n.id,
          kind: n.kind,
          title: n.title,
          summary: n.summary,
          status: n.status,
          target_type: n.target_type,
          target_id: n.target_id,
          preview: n.preview_html
        }
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/action') {
      if (revoked || auth !== 'Bearer ofc_linkto_pat_secret_12345') {
        return send(401, { ok: false, error: '无权执行发布确认动作' })
      }
      const n = notices.find(x => x.id === body.id)
      if (!n) return send(404, { ok: false, error: '通知不存在' })
      const map: Record<string, string> = { approve_publish: 'approved', reject_draft: 'rejected', ack: 'acked' }
      n.status = map[body.decision] || n.status
      return send(200, {
        ok: true,
        data: { id: n.id, status: n.status, published_article: body.decision === 'approve_publish' }
      })
    }

    return send(404, { ok: false, error: 'not found' })
  })
})

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const addr = server.address() as { port: number }
const baseUrl = `http://127.0.0.1:${addr.port}`
notices[0].preview_url = `${baseUrl}/api/plugin/connector-linkto/preview/ntf_001?exp=9999999999&sig=valid_hmac_sig`

const tmpDir = mkdtempSync(join(tmpdir(), 'linkto-of-'))
try {
  const linkStore = new OpenFlowLinkStore(tmpDir)
  check('初始状态未关联', linkStore.status().linked, false)

  const cfg = await redeemOpenFlowPairing(baseUrl, 'ofp_linkto_pair_9988', 'LinkTo Mac Test')
  linkStore.save(cfg)
  check('配对成功返回 ofc_ PAT', cfg.token.startsWith('ofc_'), true)
  check('本地状态已关联且不泄露明文 token', 'token' in linkStore.status(), false)
  check('持久化文件权限 0600', statSync(linkStore.filePath).mode & 0o777, 0o600)

  const inbox = await fetchOpenFlowInbox(cfg, 'pending')
  check('拉取 pending 队列数量', inbox.total, 1)
  check('通知类型 publish_approval', inbox.items[0].kind, 'publish_approval')

  const preview = await fetchOpenFlowPreview(inbox.items[0].preview_url)
  check('读取带签名预览成功', preview.preview.includes('OpenFlow Platform v3'), true)

  const actRes = await submitOpenFlowAction(cfg, 'ntf_001', 'approve_publish')
  check('批准发布返回 approved + published_article', actRes, { id: 'ntf_001', status: 'approved', published_article: true })

  const emptyInbox = await fetchOpenFlowInbox(cfg, 'pending')
  check('批准后 pending 队列清空', emptyInbox.total, 0)

  // 吊销后 401 报错
  revoked = true
  let got401 = false
  try {
    await fetchOpenFlowInbox(cfg, 'all')
  } catch (err) {
    got401 = String(err).includes('无效的 LinkTo 凭据')
  }
  check('吊销 PAT 后拉取收件队列拒绝', got401, true)

  linkStore.clear()
  check('解除关联后状态清空', linkStore.status().linked, false)
} finally {
  server.close()
  rmSync(tmpDir, { recursive: true, force: true })
}

if (failed > 0) {
  console.error(`\n失败 ${failed} 项`)
  process.exit(1)
}
console.log('\nLinkTo OpenFlow connector selftest 全部通过！')
