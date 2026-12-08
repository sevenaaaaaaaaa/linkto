import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * OpenFlow Platform v3 客户端连接器协议（connector-linkto）
 *
 * 完整覆盖：
 *  1. `linkto://connect?site=<url>&code=<ofp_...>` 深链解析
 *  2. 60 秒一次性配对码兑换持久 PAT (`POST /api/plugin/connector-linkto/pair/redeem`)
 *  3. 拉取待处理通知与发布审批队列 (`GET /api/plugin/connector-linkto/inbox`)
 *  4. 读取带 HMAC 签名的限时预览 (`GET /api/plugin/connector-linkto/preview/{id}?exp=...&sig=...`)
 *  5. 执行发布拍板动作 (`POST /api/plugin/connector-linkto/action`: approve_publish / reject_draft / ack)
 */

export type OpenFlowDecision = 'approve_publish' | 'reject_draft' | 'ack'

export interface OpenFlowLinkConfig {
  pluginId: 'connector-linkto'
  siteUrl: string
  token: string
  tokenId: string
  scopes: string[]
  actor?: Record<string, unknown>
  device: string
  pairedAt: string
}

export interface OpenFlowLinkStatus {
  linked: boolean
  siteUrl?: string
  tokenId?: string
  scopes?: string[]
  actor?: Record<string, unknown>
  device?: string
  pairedAt?: string
}

export interface OpenFlowNoticeItem {
  id: string
  kind: string
  title: string
  summary: string
  target_type: string
  target_id: string
  preview_html?: string
  preview_url: string
  status: string
  created_at: string
  handled_at?: string
  handled_by?: string
}

export interface OpenFlowPreviewDetail {
  id: string
  kind: string
  title: string
  summary: string
  status: string
  target_type: string
  target_id: string
  preview: string
}

export interface OpenFlowActionResult {
  id: string
  status: string
  published_article: boolean
}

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

/** 拉取待处理通知与发布确认队列 */
export async function fetchOpenFlowInbox(
  cfg: Pick<OpenFlowLinkConfig, 'siteUrl' | 'token'>,
  status: 'pending' | 'approved' | 'rejected' | 'acked' | 'all' = 'pending'
): Promise<{ items: OpenFlowNoticeItem[]; total: number }> {
  const base = cfg.siteUrl.trim().replace(/\/+$/, '')
  const res = await fetch(
    `${base}/api/plugin/connector-linkto/inbox?status=${encodeURIComponent(status)}`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.token}`
      }
    }
  )
  const raw = await res.json().catch(() => ({}))
  if (!res.ok || (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false)) {
    throw new Error(extractError(raw, `拉取 OpenFlow 收件队列失败（HTTP ${res.status}）`))
  }
  const data = unwrapEnvelope<{ items?: OpenFlowNoticeItem[]; total?: number }>(raw)
  const items = Array.isArray(data?.items) ? data.items : []
  return { items, total: typeof data?.total === 'number' ? data.total : items.length }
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

/** 执行发布确认 / 退回草稿 / 确认已读动作 */
export async function submitOpenFlowAction(
  cfg: Pick<OpenFlowLinkConfig, 'siteUrl' | 'token'>,
  id: string,
  decision: OpenFlowDecision
): Promise<OpenFlowActionResult> {
  const base = cfg.siteUrl.trim().replace(/\/+$/, '')
  const res = await fetch(`${base}/api/plugin/connector-linkto/action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${cfg.token}`
    },
    body: JSON.stringify({ id: id.trim(), decision })
  })
  const raw = await res.json().catch(() => ({}))
  if (!res.ok || (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false)) {
    throw new Error(extractError(raw, `执行动作失败（HTTP ${res.status}）`))
  }
  const data = unwrapEnvelope<OpenFlowActionResult>(raw)
  return {
    id: String(data?.id || id),
    status: String(data?.status || ''),
    published_article: Boolean(data?.published_article)
  }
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
