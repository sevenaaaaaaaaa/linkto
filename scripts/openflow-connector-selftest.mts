#!/usr/bin/env node
/**
 * OpenFlow Platform v3 连接器超环自测（connector-linkto）：
 * 验证 linkto://connect 深链解析 → 60s 配对码兑换 PAT → 收件队列与统一拍板台（DecisionDesk）
 * → 签名预览 → 文章发布审批 + AI 决策审批（带 note / execution）→ 今日简报 → 项目读写
 * → 知识库检索与写入 → Agent 目录与目标编排 → 邮件管道出站/入站/日志 → 401 吊销处理。
 * 跑：node --no-warnings --experimental-strip-types scripts/openflow-connector-selftest.mts
 */
import http from 'node:http'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dispatchOpenFlowAgent,
  fetchOpenFlowAgents,
  fetchOpenFlowBriefing,
  fetchOpenFlowEmailPipeLog,
  fetchOpenFlowInbox,
  fetchOpenFlowPreview,
  fetchOpenFlowProjects,
  ingestOpenFlowEmailPipe,
  OpenFlowLinkStore,
  parseOpenFlowDeepLink,
  pushOpenFlowKnowledge,
  queryOpenFlowKnowledge,
  redeemOpenFlowPairing,
  sendOpenFlowEmailPipe,
  submitOpenFlowAction,
  syncOpenFlowProjectTask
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

// 2. 起本地 Mock OpenFlow 服务端跑超环全链路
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
  },
  {
    id: 'ntf_002',
    kind: 'ai_decision',
    title: 'AI 决策审批：开启秋季复购优惠战役',
    summary: '风险：medium · 渠道：email · 编号：dec_901',
    target_type: 'ai_decision',
    target_id: 'dec_901',
    preview_html: '<pre>{"decision_id":"dec_901"}</pre>',
    preview_url: '',
    status: 'pending',
    created_at: '2026-12-25T10:00:00Z'
  }
]
const teamTasks: Array<Record<string, unknown>> = []
const kbList: Array<Record<string, unknown>> = [
  {
    id: 'kb_01',
    kind: 'verified_playbook',
    source: 'ActionExecutor',
    title: '[已验证有效打法] 弃单 2 小时挽回信',
    excerpt: '7 天归因转化率 +18%',
    tags: ['playbook', 'email'],
    updated_at: '2026-12-25T08:00:00Z'
  }
]
const pipeLogs: Array<Record<string, unknown>> = []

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

    const requireAuth = () => !revoked && auth === 'Bearer ofc_linkto_pat_secret_12345'

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/pair/redeem') {
      if (body.code !== 'ofp_linkto_pair_9988') return send(401, { ok: false, error: '配对码无效' })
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
      if (!requireAuth()) return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      const st = url.searchParams.get('status') || 'pending'
      const filtered = st === 'all' ? notices : notices.filter(n => n.status === st)
      return send(200, {
        ok: true,
        data: {
          items: filtered,
          total: filtered.length,
          decision_desk: {
            counts: { draft_article: 1, ai_decision: 1 },
            total: notices.filter(n => n.status === 'pending').length,
            items: []
          }
        }
      })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/preview/ntf_001') {
      if (url.searchParams.get('sig') !== 'valid_hmac_sig') return send(403, { ok: false, error: '预览链接无效或已过期' })
      const n = notices[0]
      return send(200, {
        ok: true,
        data: {
          id: n.id, kind: n.kind, title: n.title, summary: n.summary,
          status: n.status, target_type: n.target_type, target_id: n.target_id, preview: n.preview_html
        }
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/action') {
      if (!requireAuth()) return send(401, { ok: false, error: '无权执行发布确认动作' })
      const n = notices.find(x => x.id === body.id)
      if (!n) return send(404, { ok: false, error: '通知不存在' })
      const map: Record<string, string> = {
        approve_publish: 'approved',
        approve_decision: 'approved',
        reject_draft: 'rejected',
        reject_decision: 'rejected',
        ack: 'acked'
      }
      n.status = map[body.decision] || n.status
      return send(200, {
        ok: true,
        data: {
          id: n.id,
          status: n.status,
          published_article: body.decision === 'approve_publish',
          decision_result: body.decision === 'approve_decision' ? { ok: true, note: body.note || '' } : null,
          execution: body.decision === 'approve_decision' ? { id: 'exec_7788', state: 'running' } : null
        }
      })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/briefing') {
      if (!requireAuth()) return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      return send(200, {
        ok: true,
        data: {
          schema: 'linkto.briefing.v1',
          date: '2026-12-25',
          generated_at: '2026-12-25T13:00:00Z',
          mainline_top5: [{ id: 'ml_1', title: '完成双端超环发布' }],
          pending_count: 2,
          pending_counts: { ai_decision: 1, draft_article: 1 },
          campaigns: [{ id: 'cp_1', title: '年末会员活动', net_revenue: 12800, target: 20000, progress_pct: 64, paid_orders: 42 }],
          action_roi_7d: { total: 5, wins: 4, verifying: 1, attributed_revenue: 9600 },
          weekly_review: null
        }
      })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/projects') {
      if (!requireAuth()) return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      return send(200, {
        ok: true,
        data: {
          schema: 'linkto.projects.v1',
          campaigns: [{ id: 'cp_1', title: '年末会员活动' }],
          team_projects: [{ id: 'linkto_synced_project', name: 'LinkTo 协同项目', status: 'active', task_count: teamTasks.length, open_tasks: teamTasks.length, tasks: teamTasks }]
        }
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/projects') {
      if (!requireAuth()) return send(401, { ok: false, error: '无权同步项目任务' })
      const task = { id: `tsk_${teamTasks.length + 1}`, project_id: body.project_id || 'linkto_synced_project', title: body.title, status: body.status || 'todo' }
      teamTasks.push(task)
      return send(200, { ok: true, data: { ok: true, ...task } })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/knowledge') {
      if (!requireAuth()) return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      const q = (url.searchParams.get('q') || '').toLowerCase()
      const items = kbList.filter(x => !q || String(x.title).toLowerCase().includes(q))
      return send(200, { ok: true, data: { schema: 'linkto.knowledge.v1', count: items.length, items } })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/knowledge') {
      if (!requireAuth()) return send(401, { ok: false, error: '无权写入知识库' })
      const item = { id: `kb_${kbList.length + 1}`, kind: 'knowledge', source: 'linkto_kb', title: body.title, excerpt: body.content, tags: body.tags || [], updated_at: '2026-12-25T13:05:00Z' }
      kbList.push(item)
      return send(200, { ok: true, data: { ok: true, kb_id: item.id, source_id: 'lt_custom', device: 'LinkTo Mac Test' } })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/agents') {
      if (!requireAuth()) return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      return send(200, {
        ok: true,
        data: {
          schema: 'linkto.agents.v1',
          agent_posts: [{ id: 'post_1', name: '增长总监 Agent' }],
          canvas_flows: [{ id: 'cv_1', name: '新品发布画布', enabled: true, nodes_count: 6 }],
          mcp_tools: ['email_pipe_relay', 'linkto_send_approval']
        }
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/agent/dispatch') {
      if (!requireAuth()) return send(401, { ok: false, error: '无权调度 Agent 编排' })
      return send(200, { ok: true, data: { ok: true, goal: body.goal, materialized: 3 } })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/email-pipe/send') {
      if (!requireAuth()) return send(401, { ok: false, error: '无权发送邮件管道消息' })
      const msg = {
        id: 'ep_out_1', pipe_token: 'OFPIPE-00000001', direction: 'outbound',
        from_addr: 'openflow@pipe.local', to_addr: body.to || 'linkto@pipe.local',
        subject: `[OF-PIPE:OFPIPE-00000001] ${body.subject}`, body: body.body || '',
        intent: 'relay', project_id: body.project_id || '', target_kind: '', target_id: '',
        delivery_mode: 'outbox_queued', status: 'sent', result: {},
        created_at: '2026-12-25T13:10:00Z', updated_at: '2026-12-25T13:10:00Z'
      }
      pipeLogs.unshift(msg)
      return send(200, { ok: true, data: { ok: true, pipe_token: msg.pipe_token, message: msg } })
    }

    if (req.method === 'POST' && url.pathname === '/api/plugin/connector-linkto/email-pipe/inbound') {
      if (!requireAuth()) return send(401, { ok: false, error: '无权提交入站邮件流转' })
      const msg = {
        id: 'ep_in_1', pipe_token: 'OFPIPE-00000001', direction: 'inbound',
        from_addr: body.from || 'seveno@example.com', to_addr: 'openflow@pipe.local',
        subject: body.subject || '', body: body.body || '',
        intent: 'approve', project_id: body.project_id || '', target_kind: 'ai_decision', target_id: 'dec_901',
        delivery_mode: 'inbound_webhook', status: 'processed', result: { approved: true },
        created_at: '2026-12-25T13:11:00Z', updated_at: '2026-12-25T13:11:00Z'
      }
      pipeLogs.unshift(msg)
      return send(200, { ok: true, data: { ok: true, action: 'approve', message: msg } })
    }

    if (req.method === 'GET' && url.pathname === '/api/plugin/connector-linkto/email-pipe/log') {
      if (!requireAuth()) return send(401, { ok: false, error: '无效的 LinkTo 凭据' })
      const dir = url.searchParams.get('direction') || ''
      const items = dir ? pipeLogs.filter(m => m.direction === dir) : pipeLogs
      return send(200, { ok: true, data: { items } })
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
  check('拉取 pending 队列数量（含文章+AI决策）', inbox.total, 2)
  check('拉取统一拍板台 decision_desk.total', inbox.decision_desk?.total, 2)

  const preview = await fetchOpenFlowPreview(inbox.items[0].preview_url)
  check('读取带签名预览成功', preview.preview.includes('OpenFlow Platform v3'), true)

  const actPub = await submitOpenFlowAction(cfg, 'ntf_001', 'approve_publish')
  check('批准发布返回 approved + published_article', { id: actPub.id, status: actPub.status, published_article: actPub.published_article }, { id: 'ntf_001', status: 'approved', published_article: true })

  const actDec = await submitOpenFlowAction(cfg, 'ntf_002', 'approve_decision', '风险可控，放行执行')
  check('批准 AI 决策返回 approved + execution.id', { status: actDec.status, execId: (actDec.execution as { id?: string } | null)?.id }, { status: 'approved', execId: 'exec_7788' })

  const emptyInbox = await fetchOpenFlowInbox(cfg, 'pending')
  check('全部拍板后 pending 队列清空', emptyInbox.total, 0)

  const briefing = await fetchOpenFlowBriefing(cfg)
  check('拉取今日简报 schema + 归因营收', { schema: briefing.schema, rev: briefing.action_roi_7d.attributed_revenue }, { schema: 'linkto.briefing.v1', rev: 9600 })

  const syncRes = await syncOpenFlowProjectTask(cfg, { title: '跟进 LinkTo 邮件管道验收', priority: 'high' })
  check('同步项目任务返回 ok', syncRes.ok, true)
  const proj = await fetchOpenFlowProjects(cfg)
  check('读取项目总览含新同步任务', proj.team_projects[0].task_count, 1)

  const kbPush = await pushOpenFlowKnowledge(cfg, { title: 'TLS 白名单排查SOP', content: '核对 SHA-256 指纹后写入钥匙串', tags: ['security'] })
  check('写入 OpenFlow 知识库成功', kbPush.ok, true)
  const kbSearch = await queryOpenFlowKnowledge(cfg, 'TLS')
  check('按关键词检索知识库命中', kbSearch.count, 1)

  const agents = await fetchOpenFlowAgents(cfg)
  check('读取 Agent 目录含 email_pipe_relay MCP 工具', agents.mcp_tools.includes('email_pipe_relay'), true)
  const dispatch = await dispatchOpenFlowAgent(cfg, { goal: '本周提升留存 10%', materialize_actions: true })
  check('一句话目标触发编排落盘', dispatch.materialized, 3)

  const pipeOut = await sendOpenFlowEmailPipe(cfg, { subject: '秋季活动拍板单', body: '请审批', project_id: 'proj_1' })
  check('邮件管道出站签发 OF-PIPE 追踪码', pipeOut.pipe_token, 'OFPIPE-00000001')
  const pipeIn = await ingestOpenFlowEmailPipe(cfg, { subject: 'Re: [OF-PIPE:OFPIPE-00000001] 秋季活动拍板单', body: 'APPROVE 立即执行' })
  check('邮件管道入站识别 APPROVE 动作', pipeIn.action, 'approve')
  const logs = await fetchOpenFlowEmailPipeLog(cfg)
  check('拉取邮件管道审计日志条数', logs.items.length, 2)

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
console.log('\nLinkTo OpenFlow super-loop connector selftest 全部通过！')
