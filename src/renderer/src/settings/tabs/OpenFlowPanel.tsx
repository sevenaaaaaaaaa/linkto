import { useEffect, useState } from 'react'
import { api, useMailEvent } from '../../lib/api'
import { SectionTitle } from './GeneralTab'
import type {
  OpenFlowAgentsCatalog,
  OpenFlowBriefing,
  OpenFlowDecision,
  OpenFlowDecisionDesk,
  OpenFlowEmailPipeMessage,
  OpenFlowInboxStatus,
  OpenFlowKnowledgeItem,
  OpenFlowLinkStatus,
  OpenFlowNoticeItem,
  OpenFlowPreviewDetail,
  OpenFlowProjectsOverview
} from '@shared/openflow'

type SubTab = 'inbox' | 'briefing' | 'projects' | 'knowledge' | 'agents' | 'emailPipe'

const SUB_TABS: Array<{ id: SubTab; label: string }> = [
  { id: 'inbox', label: '拍板审批' },
  { id: 'briefing', label: '今日简报' },
  { id: 'projects', label: '项目协同' },
  { id: 'knowledge', label: '知识库' },
  { id: 'agents', label: 'Agent 编排' },
  { id: 'emailPipe', label: '邮件管道' }
]

const inputStyle = {
  borderColor: 'var(--border)',
  background: 'var(--bg-soft)',
  color: 'var(--fg)'
} as const

export function OpenFlowPanel() {
  const [status, setStatus] = useState<OpenFlowLinkStatus>({ linked: false })
  const [sub, setSub] = useState<SubTab>('inbox')
  const [deepLink, setDeepLink] = useState('')
  const [siteUrl, setSiteUrl] = useState('')
  const [pairCode, setPairCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [note, setNote] = useState('')

  // Inbox + DecisionDesk
  const [inboxFilter, setInboxFilter] = useState<OpenFlowInboxStatus>('pending')
  const [notices, setNotices] = useState<OpenFlowNoticeItem[]>([])
  const [decisionDesk, setDecisionDesk] = useState<OpenFlowDecisionDesk | null>(null)
  const [actionNote, setActionNote] = useState('')
  const [preview, setPreview] = useState<OpenFlowPreviewDetail | null>(null)

  // Briefing
  const [briefing, setBriefing] = useState<OpenFlowBriefing | null>(null)

  // Projects
  const [projects, setProjects] = useState<OpenFlowProjectsOverview | null>(null)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskProjectId, setTaskProjectId] = useState('')
  const [taskNote, setTaskNote] = useState('')

  // Knowledge
  const [kbQuery, setKbQuery] = useState('')
  const [kbItems, setKbItems] = useState<OpenFlowKnowledgeItem[]>([])
  const [kbTitle, setKbTitle] = useState('')
  const [kbContent, setKbContent] = useState('')
  const [kbTags, setKbTags] = useState('')

  // Agents
  const [agents, setAgents] = useState<OpenFlowAgentsCatalog | null>(null)
  const [goal, setGoal] = useState('')
  const [dispatchResult, setDispatchResult] = useState<string>('')

  // Email Pipe
  const [pipeLog, setPipeLog] = useState<OpenFlowEmailPipeMessage[]>([])
  const [pipeMode, setPipeMode] = useState<'send' | 'inbound'>('send')
  const [pipeAddr, setPipeAddr] = useState('')
  const [pipeSubject, setPipeSubject] = useState('')
  const [pipeBody, setPipeBody] = useState('')
  const [pipeProject, setPipeProject] = useState('')

  const loadStatus = async () => {
    try {
      const st = await api.openflowStatus()
      setStatus(st)
      if (st.linked) void loadTabData(sub, inboxFilter)
    } catch {
      /* ignore */
    }
  }

  const loadTabData = async (tab: SubTab, filter: OpenFlowInboxStatus = inboxFilter) => {
    setBusy(true)
    setErr('')
    try {
      if (tab === 'inbox') {
        const res = await api.openflowInbox(filter)
        if (!res.ok) setErr(res.error ?? '拉取失败')
        else {
          setNotices(res.items ?? [])
          setDecisionDesk(res.decision_desk ?? null)
        }
      } else if (tab === 'briefing') {
        const res = await api.openflowBriefing()
        if (!res.ok) setErr(res.error ?? '拉取今日简报失败')
        else setBriefing(res.briefing ?? null)
      } else if (tab === 'projects') {
        const res = await api.openflowProjects()
        if (!res.ok) setErr(res.error ?? '拉取项目失败')
        else setProjects(res.overview ?? null)
      } else if (tab === 'knowledge') {
        const res = await api.openflowKnowledgeQuery(kbQuery, 40)
        if (!res.ok) setErr(res.error ?? '检索知识库失败')
        else setKbItems(res.result?.items ?? [])
      } else if (tab === 'agents') {
        const res = await api.openflowAgents()
        if (!res.ok) setErr(res.error ?? '拉取 Agent 目录失败')
        else setAgents(res.catalog ?? null)
      } else if (tab === 'emailPipe') {
        const res = await api.openflowEmailPipeLog('')
        if (!res.ok) setErr(res.error ?? '拉取邮件管道日志失败')
        else setPipeLog(res.items ?? [])
      }
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void loadStatus() }, [])
  useMailEvent(ev => {
    if ((ev as { type: string }).type === 'connectors-changed') void loadStatus()
  })

  const doPair = async () => {
    setBusy(true)
    setErr('')
    setNote('')
    try {
      const res = await api.openflowPair(
        deepLink.trim()
          ? { deepLink: deepLink.trim() }
          : { siteUrl: siteUrl.trim(), code: pairCode.trim() }
      )
      if (!res.ok) { setErr(res.error ?? '配对失败'); return }
      setDeepLink('')
      setPairCode('')
      setNote('已关联 OpenFlow 站点')
      if (res.status) setStatus(res.status)
      void loadTabData('inbox', 'pending')
    } finally {
      setBusy(false)
    }
  }

  const doDisconnect = async () => {
    await api.openflowDisconnect()
    setStatus({ linked: false })
    setNotices([])
    setDecisionDesk(null)
    setBriefing(null)
    setProjects(null)
    setKbItems([])
    setAgents(null)
    setPipeLog([])
    setPreview(null)
    setNote('已断开 OpenFlow 关联')
  }

  const doAction = async (item: OpenFlowNoticeItem, decision: OpenFlowDecision) => {
    setBusy(true)
    setErr('')
    setNote('')
    try {
      const res = await api.openflowAction(item.id, decision, actionNote.trim() || undefined)
      if (!res.ok) { setErr(res.error ?? '操作失败'); return }
      const execId = res.result?.execution && typeof res.result.execution === 'object' ? String((res.result.execution as { id?: unknown }).id ?? '') : ''
      setNote(`已处理「${item.title}」→ ${res.result?.status ?? decision}${execId ? ` · 执行单 ${execId}` : ''}`)
      setActionNote('')
      setPreview(null)
      await loadTabData('inbox', inboxFilter)
    } finally {
      setBusy(false)
    }
  }

  const openPreview = async (item: OpenFlowNoticeItem) => {
    if (!item.preview_url) return
    setBusy(true)
    setErr('')
    try {
      const res = await api.openflowPreview(item.preview_url)
      if (!res.ok) setErr(res.error ?? '读取预览失败')
      else setPreview(res.detail ?? null)
    } finally {
      setBusy(false)
    }
  }

  const submitTask = async () => {
    if (!taskTitle.trim()) return
    setBusy(true); setErr(''); setNote('')
    try {
      const res = await api.openflowSyncProjectTask({
        title: taskTitle.trim(),
        project_id: taskProjectId.trim() || undefined,
        note: taskNote.trim() || undefined
      })
      if (!res.ok) { setErr(res.error ?? '同步失败'); return }
      setTaskTitle(''); setTaskNote('')
      setNote('已同步任务到 OpenFlow Teams+ 项目空间')
      await loadTabData('projects')
    } finally { setBusy(false) }
  }

  const submitKnowledge = async () => {
    if (!kbTitle.trim() || !kbContent.trim()) return
    setBusy(true); setErr(''); setNote('')
    try {
      const tags = kbTags.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)
      const res = await api.openflowKnowledgePush({ title: kbTitle.trim(), content: kbContent.trim(), tags })
      if (!res.ok) { setErr(res.error ?? '写入失败'); return }
      setKbTitle(''); setKbContent(''); setKbTags('')
      setNote(`已写入 OpenFlow 知识库（${res.result?.source_id ?? 'OK'}）`)
      await loadTabData('knowledge')
    } finally { setBusy(false) }
  }

  const submitDispatch = async () => {
    if (!goal.trim()) return
    setBusy(true); setErr(''); setNote(''); setDispatchResult('')
    try {
      const res = await api.openflowAgentDispatch({ goal: goal.trim(), materialize_actions: true })
      if (!res.ok) { setErr(res.error ?? '编排失败'); return }
      setGoal('')
      setNote('已触发 OpenFlow GoalOrchestrator 编排落盘')
      setDispatchResult(JSON.stringify(res.result ?? {}, null, 2).slice(0, 600))
    } finally { setBusy(false) }
  }

  const submitPipe = async () => {
    if (!pipeSubject.trim() && !pipeBody.trim()) return
    setBusy(true); setErr(''); setNote('')
    try {
      const res = pipeMode === 'send'
        ? await api.openflowEmailPipeSend({
            to: pipeAddr.trim() || undefined,
            subject: pipeSubject.trim(),
            body: pipeBody.trim(),
            project_id: pipeProject.trim() || undefined
          })
        : await api.openflowEmailPipeInbound({
            from: pipeAddr.trim() || undefined,
            subject: pipeSubject.trim(),
            body: pipeBody.trim(),
            project_id: pipeProject.trim() || undefined
          })
      if (!res.ok) { setErr(res.error ?? '提交失败'); return }
      setPipeSubject(''); setPipeBody('')
      setNote(pipeMode === 'send' ? '已发出带 [OF-PIPE] 追踪码的邮件管道消息' : '已投递入站邮件至 OpenFlow 管道')
      await loadTabData('emailPipe')
    } finally { setBusy(false) }
  }

  return (
    <div className="mb-5">
      <SectionTitle>OpenFlow 超环协同（connector-linkto）</SectionTitle>
      <div className="rounded-[var(--r-md)] border p-4 space-y-3" style={{ background: 'var(--surface-strong)', borderColor: 'var(--border)' }}>
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold" style={{ color: 'var(--fg)' }}>
                {status.linked ? status.siteUrl : '尚未关联 OpenFlow 站点'}
              </span>
              {status.linked && (
                <span className="px-1.5 py-0.5 rounded text-2xs font-medium" style={{ background: 'var(--accent-soft)', color: 'var(--accent-strong)' }}>
                  已配对
                </span>
              )}
            </div>
            <div className="text-xs mt-0.5 leading-relaxed" style={{ color: 'var(--faint)' }}>
              {status.linked
                ? `设备：${status.device ?? 'LinkTo Desktop'} · 权限：${(status.scopes ?? []).join(', ') || '默认'}`
                : '粘贴 linkto://connect 深链，或填写 OpenFlow 站点与 60 秒配对码（ofp_*），解锁拍板审批、今日简报、项目、知识库、Agent 编排与邮件管道。'}
            </div>
          </div>
          {status.linked && (
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => void loadTabData(sub)}
                disabled={busy}
                className="no-drag h-7 rounded-[var(--r-xs)] border px-2.5 text-xs disabled:opacity-40"
                style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
              >
                {busy ? '同步中…' : '刷新'}
              </button>
              <button
                onClick={() => void doDisconnect()}
                className="no-drag h-7 rounded-[var(--r-xs)] border px-2.5 text-xs"
                style={{ borderColor: 'var(--border)', color: 'var(--danger-ink)' }}
              >
                断开
              </button>
            </div>
          )}
        </div>

        {!status.linked ? (
          <div className="space-y-2 pt-2 border-t" style={{ borderColor: 'var(--border-soft)' }}>
            <input
              value={deepLink}
              onChange={e => setDeepLink(e.target.value)}
              placeholder="粘贴深链：linkto://connect?site=https://...&code=ofp_..."
              className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs font-mono outline-none"
              style={inputStyle}
            />
            <div className="flex flex-wrap gap-2">
              <input
                value={siteUrl}
                onChange={e => setSiteUrl(e.target.value)}
                placeholder="或手动填写站点：https://nownexts.com"
                className="no-drag flex-1 min-w-[180px] rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none"
                style={inputStyle}
              />
              <input
                value={pairCode}
                onChange={e => setPairCode(e.target.value)}
                placeholder="60 秒配对码：ofp_..."
                className="no-drag w-44 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs font-mono outline-none"
                style={inputStyle}
              />
              <button
                onClick={() => void doPair()}
                disabled={busy || (!deepLink.trim() && (!siteUrl.trim() || !pairCode.trim()))}
                className="no-drag h-7 rounded-[var(--r-xs)] px-3 text-xs font-medium disabled:opacity-40"
                style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}
              >
                {busy ? '配对中…' : '立即配对'}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-1 pt-2 border-t" style={{ borderColor: 'var(--border-soft)' }}>
              {SUB_TABS.map(t => {
                const active = sub === t.id
                return (
                  <button
                    key={t.id}
                    onClick={() => { setSub(t.id); void loadTabData(t.id) }}
                    className="no-drag h-7 rounded-[var(--r-xs)] px-2.5 text-xs transition-colors"
                    style={active
                      ? { background: 'var(--accent)', color: 'var(--on-accent)', fontWeight: 600 }
                      : { background: 'var(--bg-soft)', color: 'var(--muted)' }}
                  >
                    {t.label}
                  </button>
                )
              })}
            </div>

            {sub === 'inbox' && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {(['pending', 'approved', 'rejected', 'acked', 'all'] as OpenFlowInboxStatus[]).map(st => (
                    <button
                      key={st}
                      onClick={() => { setInboxFilter(st); void loadTabData('inbox', st) }}
                      className="no-drag px-2 py-0.5 rounded border text-2xs"
                      style={{
                        borderColor: inboxFilter === st ? 'var(--accent)' : 'var(--border)',
                        background: inboxFilter === st ? 'var(--accent-soft)' : 'transparent',
                        color: inboxFilter === st ? 'var(--accent-strong)' : 'var(--muted)'
                      }}
                    >
                      {st === 'pending' ? '待处理' : st === 'approved' ? '已批准' : st === 'rejected' ? '已驳回' : st === 'acked' ? '已读' : '全部'}
                    </button>
                  ))}
                  {decisionDesk && (
                    <span className="ml-auto text-2xs" style={{ color: 'var(--faint)' }}>
                      统一拍板台待办：{decisionDesk.total}
                    </span>
                  )}
                </div>

                <input
                  value={actionNote}
                  onChange={e => setActionNote(e.target.value)}
                  placeholder="审批备注（可选，随批准 / 驳回一并回写 OpenFlow 审计与执行记录）"
                  className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none"
                  style={inputStyle}
                />

                {notices.length === 0 ? (
                  <div className="text-xs py-3 text-center" style={{ color: 'var(--faint)' }}>当前筛选下暂无通知或待审批事项</div>
                ) : (
                  <div className="space-y-2 max-h-72 overflow-y-auto">
                    {notices.map(it => {
                      const isDecision = it.target_type === 'ai_decision' || it.target_type === 'canvas_gate' || it.target_type === 'mflow_gate' || it.target_type === 'partner_invite' || it.kind === 'ai_decision'
                      const isArticle = it.target_type === 'article' || it.kind === 'publish_approval'
                      return (
                        <div key={it.id} className="rounded-[var(--r-sm)] border p-2.5 text-xs space-y-1.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                          <div className="flex items-center gap-2">
                            <span className="px-1.5 py-0.5 rounded text-2xs" style={{ background: 'var(--accent-soft)', color: 'var(--accent-strong)' }}>
                              {it.kind || it.target_type || 'notice'}
                            </span>
                            <span className="font-medium flex-1 truncate" style={{ color: 'var(--fg)' }}>{it.title}</span>
                            <span className="text-2xs" style={{ color: 'var(--faint)' }}>{it.status}</span>
                          </div>
                          {it.summary && <div className="text-2xs leading-relaxed" style={{ color: 'var(--muted)' }}>{it.summary}</div>}
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {it.preview_url && (
                              <button onClick={() => void openPreview(it)} className="no-drag h-6 rounded border px-2 text-2xs" style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}>
                                预览
                              </button>
                            )}
                            {it.status === 'pending' && isArticle && (
                              <>
                                <button onClick={() => void doAction(it, 'approve_publish')} className="no-drag h-6 rounded px-2 text-2xs font-medium" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>
                                  批准发布
                                </button>
                                <button onClick={() => void doAction(it, 'reject_draft')} className="no-drag h-6 rounded border px-2 text-2xs" style={{ borderColor: 'var(--border)', color: 'var(--danger-ink)' }}>
                                  退回草稿
                                </button>
                              </>
                            )}
                            {it.status === 'pending' && isDecision && (
                              <>
                                <button onClick={() => void doAction(it, 'approve_decision')} className="no-drag h-6 rounded px-2 text-2xs font-medium" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>
                                  批准执行
                                </button>
                                <button onClick={() => void doAction(it, 'reject_decision')} className="no-drag h-6 rounded border px-2 text-2xs" style={{ borderColor: 'var(--border)', color: 'var(--danger-ink)' }}>
                                  驳回提案
                                </button>
                              </>
                            )}
                            {it.status === 'pending' && (
                              <button onClick={() => void doAction(it, 'ack')} className="no-drag h-6 rounded border px-2 text-2xs" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                                确认已读
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {preview && (
                  <div className="rounded-[var(--r-sm)] border p-2.5 text-xs space-y-1" style={{ borderColor: 'var(--border)', background: 'var(--bg-soft)' }}>
                    <div className="flex items-center justify-between">
                      <span className="font-medium" style={{ color: 'var(--fg)' }}>签名预览：{preview.title}</span>
                      <button onClick={() => setPreview(null)} className="no-drag text-2xs" style={{ color: 'var(--muted)' }}>关闭</button>
                    </div>
                    <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap text-2xs font-mono" style={{ color: 'var(--muted)' }}>
                      {preview.preview.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || preview.summary}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {sub === 'briefing' && (
              <div className="space-y-2 text-xs">
                {!briefing ? (
                  <div style={{ color: 'var(--faint)' }}>点击上方「刷新」拉取 OpenFlow 今日简报</div>
                ) : (
                  <>
                    <div className="grid grid-cols-3 gap-2">
                      <div className="rounded-[var(--r-sm)] border p-2.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                        <div className="text-2xs" style={{ color: 'var(--faint)' }}>待拍板</div>
                        <div className="text-base font-semibold mt-0.5" style={{ color: 'var(--fg)' }}>{briefing.pending_count}</div>
                      </div>
                      <div className="rounded-[var(--r-sm)] border p-2.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                        <div className="text-2xs" style={{ color: 'var(--faint)' }}>7 天有效拍板</div>
                        <div className="text-base font-semibold mt-0.5" style={{ color: 'var(--ok-ink)' }}>
                          {briefing.action_roi_7d?.wins ?? 0} / {briefing.action_roi_7d?.total ?? 0}
                        </div>
                      </div>
                      <div className="rounded-[var(--r-sm)] border p-2.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                        <div className="text-2xs" style={{ color: 'var(--faint)' }}>7 天归因营收</div>
                        <div className="text-base font-semibold mt-0.5" style={{ color: 'var(--fg)' }}>
                          ¥{Number(briefing.action_roi_7d?.attributed_revenue ?? 0).toFixed(0)}
                        </div>
                      </div>
                    </div>
                    {briefing.campaigns.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-2xs font-medium" style={{ color: 'var(--faint)' }}>活跃战役</div>
                        {briefing.campaigns.map(cp => (
                          <div key={cp.id} className="flex items-center justify-between rounded-[var(--r-xs)] border px-2.5 py-1.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                            <span className="truncate" style={{ color: 'var(--fg)' }}>{cp.title}</span>
                            <span className="text-2xs shrink-0" style={{ color: 'var(--muted)' }}>
                              ¥{cp.net_revenue} / ¥{cp.target}（{cp.progress_pct}% · {cp.paid_orders} 单）
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {sub === 'projects' && (
              <div className="space-y-2.5 text-xs">
                {projects && (
                  <div className="space-y-1 max-h-40 overflow-y-auto">
                    {projects.team_projects.map(p => (
                      <div key={p.id} className="flex items-center justify-between rounded-[var(--r-xs)] border px-2.5 py-1.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                        <span className="font-medium truncate" style={{ color: 'var(--fg)' }}>{p.name}</span>
                        <span className="text-2xs shrink-0" style={{ color: 'var(--faint)' }}>
                          未完成 {p.open_tasks} / 总计 {p.task_count}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-soft)' }}>
                  <div className="text-2xs font-medium" style={{ color: 'var(--faint)' }}>同步一条任务到 OpenFlow Teams+</div>
                  <div className="flex gap-2">
                    <input value={taskTitle} onChange={e => setTaskTitle(e.target.value)} placeholder="任务标题" className="no-drag flex-1 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                    <input value={taskProjectId} onChange={e => setTaskProjectId(e.target.value)} placeholder="项目 ID（留空默认）" className="no-drag w-40 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                  </div>
                  <input value={taskNote} onChange={e => setTaskNote(e.target.value)} placeholder="任务说明（可选）" className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                  <button onClick={() => void submitTask()} disabled={busy || !taskTitle.trim()} className="no-drag h-7 rounded-[var(--r-xs)] px-3 text-xs font-medium disabled:opacity-40" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>
                    同步到 OpenFlow 项目
                  </button>
                </div>
              </div>
            )}

            {sub === 'knowledge' && (
              <div className="space-y-2.5 text-xs">
                <div className="flex gap-2">
                  <input value={kbQuery} onChange={e => setKbQuery(e.target.value)} placeholder="检索 OpenFlow 知识库与已验证 Playbook…" className="no-drag flex-1 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                  <button onClick={() => void loadTabData('knowledge')} disabled={busy} className="no-drag h-7 rounded-[var(--r-xs)] border px-2.5 text-xs" style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}>
                    检索
                  </button>
                </div>
                {kbItems.length > 0 && (
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {kbItems.map(item => (
                      <div key={item.id} className="rounded-[var(--r-xs)] border px-2.5 py-1.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                        <div className="font-medium truncate" style={{ color: 'var(--fg)' }}>{item.title}</div>
                        {item.excerpt && <div className="text-2xs mt-0.5 line-clamp-2" style={{ color: 'var(--muted)' }}>{item.excerpt}</div>}
                      </div>
                    ))}
                  </div>
                )}
                <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-soft)' }}>
                  <div className="text-2xs font-medium" style={{ color: 'var(--faint)' }}>沉淀知识到 OpenFlow</div>
                  <div className="flex gap-2">
                    <input value={kbTitle} onChange={e => setKbTitle(e.target.value)} placeholder="知识标题" className="no-drag flex-1 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                    <input value={kbTags} onChange={e => setKbTags(e.target.value)} placeholder="标签（逗号分隔）" className="no-drag w-40 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                  </div>
                  <textarea value={kbContent} onChange={e => setKbContent(e.target.value)} rows={2} placeholder="正文内容…" className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                  <button onClick={() => void submitKnowledge()} disabled={busy || !kbTitle.trim() || !kbContent.trim()} className="no-drag h-7 rounded-[var(--r-xs)] px-3 text-xs font-medium disabled:opacity-40" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>
                    写入知识库
                  </button>
                </div>
              </div>
            )}

            {sub === 'agents' && (
              <div className="space-y-2.5 text-xs">
                {agents && (
                  <div className="text-2xs" style={{ color: 'var(--muted)' }}>
                    AI 岗位：{agents.agent_posts.length} · 增长画布：{agents.canvas_flows.length} · MCP 工具：{agents.mcp_tools.length}
                  </div>
                )}
                <textarea
                  value={goal}
                  onChange={e => setGoal(e.target.value)}
                  rows={2}
                  placeholder="输入一句话业务目标，由 OpenFlow GoalOrchestrator 自动拆解并落盘动作…"
                  className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none"
                  style={inputStyle}
                />
                <button onClick={() => void submitDispatch()} disabled={busy || !goal.trim()} className="no-drag h-7 rounded-[var(--r-xs)] px-3 text-xs font-medium disabled:opacity-40" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>
                  触发目标编排
                </button>
                {dispatchResult && (
                  <pre className="max-h-36 overflow-y-auto rounded-[var(--r-xs)] border p-2 text-2xs font-mono whitespace-pre-wrap" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)', color: 'var(--muted)' }}>
                    {dispatchResult}
                  </pre>
                )}
              </div>
            )}

            {sub === 'emailPipe' && (
              <div className="space-y-2.5 text-xs">
                <div className="flex gap-2">
                  <button
                    onClick={() => setPipeMode('send')}
                    className="no-drag h-6 rounded px-2 text-2xs"
                    style={pipeMode === 'send' ? { background: 'var(--accent)', color: 'var(--on-accent)' } : { background: 'var(--bg-soft)', color: 'var(--muted)' }}
                  >
                    出站发信（生成 OF-PIPE 追踪码）
                  </button>
                  <button
                    onClick={() => setPipeMode('inbound')}
                    className="no-drag h-6 rounded px-2 text-2xs"
                    style={pipeMode === 'inbound' ? { background: 'var(--accent)', color: 'var(--on-accent)' } : { background: 'var(--bg-soft)', color: 'var(--muted)' }}
                  >
                    入站投递（APPROVE/REJECT 或标签分流）
                  </button>
                </div>
                <div className="flex gap-2">
                  <input value={pipeAddr} onChange={e => setPipeAddr(e.target.value)} placeholder={pipeMode === 'send' ? '收件人邮箱（可选）' : '发件人邮箱（可选）'} className="no-drag flex-1 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                  <input value={pipeProject} onChange={e => setPipeProject(e.target.value)} placeholder="项目 ID（可选）" className="no-drag w-36 rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                </div>
                <input value={pipeSubject} onChange={e => setPipeSubject(e.target.value)} placeholder={pipeMode === 'send' ? '邮件主题' : '主题（可含 [OF-PIPE:xxx] / [PRODECK:slug] / [MFLOW]）'} className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                <textarea value={pipeBody} onChange={e => setPipeBody(e.target.value)} rows={2} placeholder={pipeMode === 'send' ? '正文内容…' : '首行写 APPROVE / REJECT 或正文内容…'} className="no-drag w-full rounded-[var(--r-xs)] border px-2.5 py-1.5 text-xs outline-none" style={inputStyle} />
                <button onClick={() => void submitPipe()} disabled={busy || (!pipeSubject.trim() && !pipeBody.trim())} className="no-drag h-7 rounded-[var(--r-xs)] px-3 text-xs font-medium disabled:opacity-40" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>
                  {pipeMode === 'send' ? '经邮件管道发送' : '提交入站邮件流转'}
                </button>
                {pipeLog.length > 0 && (
                  <div className="space-y-1 max-h-40 overflow-y-auto pt-1 border-t" style={{ borderColor: 'var(--border-soft)' }}>
                    {pipeLog.slice(0, 12).map(m => (
                      <div key={m.id} className="rounded-[var(--r-xs)] border px-2.5 py-1.5" style={{ borderColor: 'var(--border-soft)', background: 'var(--bg-soft)' }}>
                        <div className="flex items-center gap-2">
                          <span className="text-2xs font-mono" style={{ color: 'var(--accent-strong)' }}>{m.direction}</span>
                          <span className="truncate flex-1" style={{ color: 'var(--fg)' }}>{m.subject}</span>
                          <span className="text-2xs" style={{ color: 'var(--faint)' }}>{m.status}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {err && <div className="text-xs" style={{ color: 'var(--danger-ink)' }}>{err}</div>}
        {note && <div className="text-xs" style={{ color: 'var(--ok-ink)' }}>{note}</div>}
      </div>
    </div>
  )
}
