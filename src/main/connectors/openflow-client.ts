import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  OpenFlowActionResult,
  OpenFlowAgentDispatchInput,
  OpenFlowAgentsCatalog,
  OpenFlowBriefing,
  OpenFlowDecision,
  OpenFlowEmailPipeInboundInput,
  OpenFlowEmailPipeMessage,
  OpenFlowEmailPipeSendInput,
  OpenFlowInboxResult,
  OpenFlowInboxStatus,
  OpenFlowKnowledgePushInput,
  OpenFlowKnowledgeResult,
  OpenFlowLinkConfig,
  OpenFlowLinkStatus,
  OpenFlowNoticeItem,
  OpenFlowPreviewDetail,
  OpenFlowProjectTaskInput,
  OpenFlowProjectsOverview
} from '@shared/openflow'

export type {
  OpenFlowActionResult,
  OpenFlowAgentDispatchInput,
  OpenFlowAgentsCatalog,
  OpenFlowBriefing,
  OpenFlowDecision,
  OpenFlowEmailPipeInboundInput,
  OpenFlowEmailPipeMessage,
  OpenFlowEmailPipeSendInput,
  OpenFlowInboxResult,
  OpenFlowInboxStatus,
  OpenFlowKnowledgePushInput,
  OpenFlowKnowledgeResult,
  OpenFlowLinkConfig,
  OpenFlowLinkStatus,
  OpenFlowNoticeItem,
  OpenFlowPreviewDetail,
  OpenFlowProjectTaskInput,
  OpenFlowProjectsOverview
}

/**
 * OpenFlow Platform v3 客户端连接器协议（connector-linkto 超环完整版）
 *
 * 覆盖：
 *  1. `linkto://connect?site=<url>&code=<ofp_...>` 深链解析与 60 秒配对码兑换 PAT
 *  2. 审批队列 + 统一拍板台 (`GET inbox`)、限时预览 (`GET preview/{id}`)、五类审批拍板 (`POST action`)
 *  3. 深度协同：今日简报 (`GET briefing`)、项目读写 (`GET/POST projects`)、知识库互通 (`GET/POST knowledge`)、Agent 编排 (`GET agents` / `POST agent/dispatch`)
 *  4. 邮件管道：`POST email-pipe/send`、`POST email-pipe/inbound`、`GET email-pipe/log`
 */

type AuthCfg = Pick<OpenFlowLinkConfig, 'siteUrl' | 'token'>

function unwrapEnvelope<T>(raw: unknown): T {
  if (raw && typeof raw === 'object' && 'data' in raw) {
    const inner = (raw as { data?: unknown }).data
    if (inner && typeof inner === 'object') return inner as T
  }
  return raw as T
}

function extractError(raw: unknown, fallback: string): string {
  if (raw && typeof raw === 'object' && 'error' in raw) {
    const msg = (raw as { error?: unknown }).error
    if (typeof msg === 'string' && msg.trim()) return msg.trim()
  }
  return fallback
}

async function ofRequest<T>(
  cfg: AuthCfg,
  method: 'GET' | 'POST',
  path: string,
  fallbackError: string,
  body?: unknown
): Promise<T> {
  const base = cfg.siteUrl.trim().replace(/\/+$/, '')
  const res = await fetch(`${base}/api/plugin/connector-linkto/${path.replace(/^\/+/, '')}`, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${cfg.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })
  const raw = await res.json().catch(() => ({}))
  if (!res.ok || (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false)) {
    throw new Error(extractError(raw, `${fallbackError}（HTTP ${res.status}）`))
  }
  return unwrapEnvelope<T>(raw)
}

/** 解析 `linkto://connect?site=<url>&code=<ofp_...>` 深链 */
export function parseOpenFlowDeepLink(uri: string): { siteUrl: string; code: string } | null {
  const trimmed = String(uri || '').trim()
  if (!/^linkto:\/\/connect(?:\?|$)/i.test(trimmed)) return null
  try {
    const u = new URL(trimmed)
    const site = (u.searchParams.get('site') || '').trim().replace(/\/+$/, '')
    const code = (u.searchParams.get('code') || '').trim()
    if (!/^https?:\/\//i.test(site)) return null
    if (!code.startsWith('ofp_') || code.length < 8) return null
    return { siteUrl: site, code }
  } catch {
    return null
  }
}

/** 使用 60 秒一次性配对码兑换持久 PAT (`ofc_*`) */
export async function redeemOpenFlowPairing(
  siteUrl: string,
  code: string,
  device = 'LinkTo Desktop'
): Promise<OpenFlowLinkConfig> {
  const base = siteUrl.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('OpenFlow 站点地址无效（需以 http:// 或 https:// 开头）')
  const cleanCode = code.trim()
  if (!cleanCode.startsWith('ofp_')) throw new Error('配对码格式无效（需以 ofp_ 开头）')

  const res = await fetch(`${base}/api/plugin/connector-linkto/pair/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ code: cleanCode, device: device.trim() || 'LinkTo Desktop' })
  })
  const raw = await res.json().catch(() => ({}))
  if (!res.ok || (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false)) {
    throw new Error(extractError(raw, `OpenFlow 配对失败（HTTP ${res.status}）`))
  }
  const data = unwrapEnvelope<{
    token?: string
    token_id?: string
    scopes?: string[]
    actor?: Record<string, unknown>
  }>(raw)
  const token = String(data?.token || '').trim()
  if (!token.startsWith('ofc_')) throw new Error('OpenFlow 未返回有效的客户端 PAT（ofc_*）')

  return {
    pluginId: 'connector-linkto',
    siteUrl: base,
    token,
    tokenId: String(data?.token_id || ''),
    scopes: Array.isArray(data?.scopes) ? data.scopes.map(String) : ['notify.read', 'publish.approve'],
    actor: data?.actor && typeof data.actor === 'object' ? data.actor : undefined,
    device: device.trim() || 'LinkTo Desktop',
    pairedAt: new Date().toISOString()
  }
}

/** 拉取待处理通知、发布确认队列与统一拍板台（DecisionDesk） */
export async function fetchOpenFlowInbox(
  cfg: AuthCfg,
  status: OpenFlowInboxStatus = 'pending'
): Promise<OpenFlowInboxResult> {
  const data = await ofRequest<{
    items?: OpenFlowNoticeItem[]
    total?: number
    decision_desk?: OpenFlowInboxResult['decision_desk']
  }>(cfg, 'GET', `inbox?status=${encodeURIComponent(status)}`, '拉取 OpenFlow 收件队列失败')
  const items = Array.isArray(data?.items) ? data.items : []
  return {
    items,
    total: typeof data?.total === 'number' ? data.total : items.length,
    ...(data?.decision_desk ? { decision_desk: data.decision_desk } : {})
  }
}

/** 读取带 HMAC 签名的限时预览内容 */
export async function fetchOpenFlowPreview(previewUrl: string): Promise<OpenFlowPreviewDetail> {
  const target = previewUrl.trim()
  if (!/^https?:\/\//i.test(target)) throw new Error('预览链接必须是 http(s) 地址')
  const res = await fetch(target, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  })
  const raw = await res.json().catch(() => ({}))
  if (!res.ok || (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false)) {
    throw new Error(extractError(raw, `读取预览失败（HTTP ${res.status}）`))
  }
  return unwrapEnvelope<OpenFlowPreviewDetail>(raw)
}

/** 执行发布确认 / 退回草稿 / AI 决策审批 / 确认已读动作 */
export async function submitOpenFlowAction(
  cfg: AuthCfg,
  id: string,
  decision: OpenFlowDecision,
  note?: string
): Promise<OpenFlowActionResult> {
  const data = await ofRequest<OpenFlowActionResult>(
    cfg,
    'POST',
    'action',
    '执行动作失败',
    {
      id: id.trim(),
      decision,
      ...(note?.trim() ? { note: note.trim() } : {})
    }
  )
  return {
    id: String(data?.id || id),
    status: String(data?.status || ''),
    published_article: Boolean(data?.published_article),
    ...(data?.decision_result !== undefined ? { decision_result: data.decision_result } : {}),
    ...(data?.execution !== undefined ? { execution: data.execution } : {})
  }
}

/** 拉取 OpenFlow 今日简报（主线 + 拍板台 + 战役 + 7 天动作 ROI + 周报） */
export async function fetchOpenFlowBriefing(cfg: AuthCfg): Promise<OpenFlowBriefing> {
  return ofRequest<OpenFlowBriefing>(cfg, 'GET', 'briefing', '拉取 OpenFlow 今日简报失败')
}

/** 拉取 OpenFlow 战役与 Teams+ 项目任务总览 */
export async function fetchOpenFlowProjects(cfg: AuthCfg): Promise<OpenFlowProjectsOverview> {
  return ofRequest<OpenFlowProjectsOverview>(cfg, 'GET', 'projects', '拉取 OpenFlow 项目总览失败')
}

/** 从 LinkTo 同步/创建一条项目任务到 OpenFlow Teams+ ProjectSystem */
export async function syncOpenFlowProjectTask(
  cfg: AuthCfg,
  input: OpenFlowProjectTaskInput
): Promise<Record<string, unknown>> {
  if (!input.title?.trim()) throw new Error('缺少任务标题 title')
  return ofRequest<Record<string, unknown>>(cfg, 'POST', 'projects', '同步项目任务到 OpenFlow 失败', input)
}

/** 检索 OpenFlow 知识库与已验证 Playbook */
export async function queryOpenFlowKnowledge(
  cfg: AuthCfg,
  q = '',
  limit = 40
): Promise<OpenFlowKnowledgeResult> {
  const qs = new URLSearchParams()
  if (q.trim()) qs.set('q', q.trim())
  if (limit > 0) qs.set('limit', String(Math.min(100, Math.max(1, Math.floor(limit)))))
  const suffix = qs.toString() ? `knowledge?${qs.toString()}` : 'knowledge'
  const data = await ofRequest<OpenFlowKnowledgeResult>(cfg, 'GET', suffix, '检索 OpenFlow 知识库失败')
  return {
    schema: data?.schema || 'linkto.knowledge.v1',
    count: typeof data?.count === 'number' ? data.count : Array.isArray(data?.items) ? data.items.length : 0,
    items: Array.isArray(data?.items) ? data.items : []
  }
}

/** 将 LinkTo 知识写入 OpenFlow 知识库 */
export async function pushOpenFlowKnowledge(
  cfg: AuthCfg,
  input: OpenFlowKnowledgePushInput
): Promise<{ ok: boolean; kb_id: string; source_id: string; device?: string }> {
  if (!input.title?.trim() || !input.content?.trim()) throw new Error('需要提供知识标题与正文')
  return ofRequest<{ ok: boolean; kb_id: string; source_id: string; device?: string }>(
    cfg,
    'POST',
    'knowledge',
    '写入 OpenFlow 知识库失败',
    input
  )
}

/** 拉取 OpenFlow AI 岗位、画布流与 MCP 工具目录 */
export async function fetchOpenFlowAgents(cfg: AuthCfg): Promise<OpenFlowAgentsCatalog> {
  const data = await ofRequest<OpenFlowAgentsCatalog>(cfg, 'GET', 'agents', '拉取 OpenFlow Agent 目录失败')
  return {
    schema: data?.schema || 'linkto.agents.v1',
    agent_posts: Array.isArray(data?.agent_posts) ? data.agent_posts : [],
    canvas_flows: Array.isArray(data?.canvas_flows) ? data.canvas_flows : [],
    mcp_tools: Array.isArray(data?.mcp_tools) ? data.mcp_tools : []
  }
}

/** 一句话目标触发 OpenFlow GoalOrchestrator 编排落盘 */
export async function dispatchOpenFlowAgent(
  cfg: AuthCfg,
  input: OpenFlowAgentDispatchInput
): Promise<Record<string, unknown>> {
  if (!input.goal?.trim()) throw new Error('请提供业务目标 goal')
  return ofRequest<Record<string, unknown>>(cfg, 'POST', 'agent/dispatch', '触发 OpenFlow Agent 编排失败', input)
}

/** 邮件管道出站：发送带 [OF-PIPE:<token>] 追踪码的可回复流转邮件 */
export async function sendOpenFlowEmailPipe(
  cfg: AuthCfg,
  input: OpenFlowEmailPipeSendInput
): Promise<Record<string, unknown>> {
  if (!input.subject?.trim() && !input.body?.trim()) throw new Error('缺少邮件主题或正文')
  return ofRequest<Record<string, unknown>>(cfg, 'POST', 'email-pipe/send', '发送 OpenFlow 邮件管道消息失败', input)
}

/** 邮件管道入站：把回复或标签邮件提交给 OpenFlow 自动驱动审批或项目分流 */
export async function ingestOpenFlowEmailPipe(
  cfg: AuthCfg,
  input: OpenFlowEmailPipeInboundInput
): Promise<Record<string, unknown>> {
  if (!input.subject?.trim() && !input.body?.trim()) throw new Error('缺少入站邮件主题或正文')
  return ofRequest<Record<string, unknown>>(cfg, 'POST', 'email-pipe/inbound', '提交入站邮件流转失败', input)
}

/** 拉取邮件管道流转审计日志 */
export async function fetchOpenFlowEmailPipeLog(
  cfg: AuthCfg,
  direction: '' | 'outbound' | 'inbound' = ''
): Promise<{ items: OpenFlowEmailPipeMessage[] }> {
  const path = direction ? `email-pipe/log?direction=${encodeURIComponent(direction)}` : 'email-pipe/log'
  const data = await ofRequest<{ items?: OpenFlowEmailPipeMessage[] }>(cfg, 'GET', path, '拉取邮件管道日志失败')
  return { items: Array.isArray(data?.items) ? data.items : [] }
}

/** 本地安全持久化存储（<dataDir>/openflow-link.json，权限 0600） */
export class OpenFlowLinkStore {
  readonly filePath: string

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'openflow-link.json')
  }

  load(): OpenFlowLinkConfig | null {
    if (!existsSync(this.filePath)) return null
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<OpenFlowLinkConfig>
      if (!raw?.siteUrl || !raw?.token) return null
      return {
        pluginId: 'connector-linkto',
        siteUrl: String(raw.siteUrl).replace(/\/+$/, ''),
        token: String(raw.token),
        tokenId: String(raw.tokenId || ''),
        scopes: Array.isArray(raw.scopes) ? raw.scopes.map(String) : [],
        actor: raw.actor,
        device: String(raw.device || 'LinkTo Desktop'),
        pairedAt: String(raw.pairedAt || '')
      }
    } catch {
      return null
    }
  }

  save(cfg: OpenFlowLinkConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 })
  }

  clear(): void {
    if (existsSync(this.filePath)) unlinkSync(this.filePath)
  }

  status(): OpenFlowLinkStatus {
    const cfg = this.load()
    if (!cfg) return { linked: false }
    return {
      linked: true,
      siteUrl: cfg.siteUrl,
      tokenId: cfg.tokenId,
      scopes: cfg.scopes,
      actor: cfg.actor,
      device: cfg.device,
      pairedAt: cfg.pairedAt
    }
  }
}
