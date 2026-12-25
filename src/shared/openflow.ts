/** OpenFlow Platform v3 连接器（connector-linkto）超环共享协议类型 */

export type OpenFlowDecision =
  | 'approve_publish'
  | 'reject_draft'
  | 'approve_decision'
  | 'reject_decision'
  | 'ack'

export type OpenFlowInboxStatus = 'pending' | 'approved' | 'rejected' | 'acked' | 'all'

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

export interface OpenFlowDecisionDesk {
  counts: Record<string, number>
  total: number
  items: Record<string, unknown>[]
}

export interface OpenFlowInboxResult {
  items: OpenFlowNoticeItem[]
  total: number
  decision_desk?: OpenFlowDecisionDesk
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
  decision_result?: Record<string, unknown> | null
  execution?: Record<string, unknown> | null
}

export interface OpenFlowBriefingCampaign {
  id: string
  title: string
  net_revenue: number
  target: number
  progress_pct: number
  paid_orders: number
}

export interface OpenFlowBriefing {
  schema: string
  date: string
  generated_at: string
  mainline_top5: Record<string, unknown>[]
  pending_count: number
  pending_counts: Record<string, number>
  campaigns: OpenFlowBriefingCampaign[]
  action_roi_7d: {
    total: number
    wins: number
    verifying: number
    attributed_revenue: number
  }
  weekly_review: Record<string, unknown> | null
}

export interface OpenFlowTeamProject {
  id: string
  name: string
  status: string
  task_count: number
  open_tasks: number
  tasks: Record<string, unknown>[]
}

export interface OpenFlowProjectsOverview {
  schema: string
  campaigns: Record<string, unknown>[]
  team_projects: OpenFlowTeamProject[]
}

export interface OpenFlowProjectTaskInput {
  project_id?: string
  project_name?: string
  title: string
  note?: string
  status?: 'todo' | 'doing' | 'review' | 'done'
  priority?: 'low' | 'normal' | 'high' | 'urgent'
  assignee?: string
  due?: string
}

export interface OpenFlowKnowledgeItem {
  id: string
  kind: 'knowledge' | 'verified_playbook' | string
  source: string
  title: string
  excerpt: string
  tags: string[]
  updated_at: string
}

export interface OpenFlowKnowledgeResult {
  schema: string
  count: number
  items: OpenFlowKnowledgeItem[]
}

export interface OpenFlowKnowledgePushInput {
  title: string
  content: string
  source_id?: string
  tags?: string[]
}

export interface OpenFlowAgentsCatalog {
  schema: string
  agent_posts: Record<string, unknown>[]
  canvas_flows: Array<{
    id: string
    name: string
    enabled: boolean
    nodes_count: number
  }>
  mcp_tools: string[]
}

export interface OpenFlowAgentDispatchInput {
  goal: string
  keyword?: string
  offer_slug?: string
  product_slug?: string
  target_revenue?: number
  materialize_actions?: boolean
}

export interface OpenFlowEmailPipeSendInput {
  to?: string
  from?: string
  subject: string
  body: string
  intent?: string
  project_id?: string
  target_kind?: string
  target_id?: string
  pipe_token?: string
}

export interface OpenFlowEmailPipeInboundInput {
  from?: string
  to?: string
  subject: string
  body: string
  pipe_token?: string
  project_id?: string
  target_kind?: string
  target_id?: string
}

export interface OpenFlowEmailPipeMessage {
  id: string
  pipe_token: string
  direction: 'outbound' | 'inbound' | string
  from_addr: string
  to_addr: string
  subject: string
  body: string
  intent: string
  project_id: string
  target_kind: string
  target_id: string
  delivery_mode: string
  status: string
  result: Record<string, unknown>
  created_at: string
  updated_at: string
}
