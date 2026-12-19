import { useEffect, useState } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { themedStyles, T, accountInitial } from '../theme'
import { useMail } from '../store/mail'
import { Icon } from '../ui/Icon'
import { linkToCore } from '../native/LinkToCore'
import { DEFAULT_RELAY, getRelayUrl, setRelayUrl } from '../fly/relay'
import { getAIConfig, saveAIConfig } from '../ai/client'
import { MITM_POLICY_OPTIONS, type MitmPolicy } from '../security/guard'
import { formatFingerprint } from '../security/trusted-ca'

export function SettingsScreen() {
  const {
    accounts, deleteAccount, openAccount, lockNow, setTab, go,
    mitmPolicy, setMitmPolicy, trustedCas, refreshTrustedCas, trustCaWithPassword, removeTrustedCa
  } = useMail()
  const [relay, setRelay] = useState(DEFAULT_RELAY)
  const [relayNote, setRelayNote] = useState('')
  const [aiBase, setAiBase] = useState('https://api.openai.com/v1')
  const [aiModel, setAiModel] = useState('gpt-4o-mini')
  const [aiKey, setAiKey] = useState('')
  const [aiHasKey, setAiHasKey] = useState(false)
  const [aiNote, setAiNote] = useState('')
  const [caOpen, setCaOpen] = useState(false)
  const [caLabel, setCaLabel] = useState('')
  const [caPem, setCaPem] = useState('')
  const [caPass, setCaPass] = useState('')
  const [caBusy, setCaBusy] = useState(false)
  const [caErr, setCaErr] = useState('')
  const [caNote, setCaNote] = useState('')

  useEffect(() => {
    void getRelayUrl().then(setRelay)
    void getAIConfig().then(c => { setAiBase(c.baseUrl); setAiModel(c.model); setAiHasKey(c.hasKey) })
    void refreshTrustedCas()
  }, [refreshTrustedCas])

  const saveAI = async (clear = false) => {
    if (!clear && !aiHasKey && !aiKey.trim()) { setAiNote('请输入 AI Key'); return }
    await saveAIConfig({ baseUrl: aiBase, model: aiModel, ...(clear ? { key: '' } : aiKey.trim() ? { key: aiKey.trim() } : {}) })
    setAiKey('')
    setAiHasKey(clear ? false : true)
    setAiNote(clear ? 'AI Key 已清除' : '已保存；Key 存系统钥匙串')
  }

  const saveRelay = async () => {
    await setRelayUrl(relay === DEFAULT_RELAY ? '' : relay)
    setRelayNote('已保存；下一封密信生效')
  }

  const manage = () => {
    setTab('mail')
    go('accounts')
  }

  const confirmDelete = (id: string, email: string) => {
    Alert.alert('删除账户', '会同时删除钥匙串里的凭据。确定删除 ' + email + '？', [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => void deleteAccount(id) }
    ])
  }

  const pickCaFile = async () => {
    setCaErr('')
    try {
      const file = await linkToCore.pickBackup()
      if (!file) return
      setCaPem(file.text)
      if (!caLabel.trim()) {
        setCaLabel(file.name.replace(/\.(pem|crt|cer|txt)$/i, ''))
      }
    } catch (e) {
      setCaErr(e instanceof Error ? e.message : String(e))
    }
  }

  const saveTrustedCa = async () => {
    if (caBusy) return
    if (!caPem.trim()) { setCaErr('请粘贴或选择 PEM 证书内容'); return }
    if (!caPass) { setCaErr('请输入主密码以确认授权'); return }
    setCaBusy(true)
    setCaErr('')
    setCaNote('')
    try {
      const problem = await trustCaWithPassword(caPass, {
        pem: caPem,
        label: caLabel.trim() || '自定义 CA',
        isCa: true
      })
      if (problem) { setCaErr(problem); return }
      void linkToCore.haptic('light')
      setCaOpen(false)
      setCaLabel('')
      setCaPem('')
      setCaPass('')
      setCaNote('已保存受信任 CA 到本机钥匙串')
    } finally {
      setCaBusy(false)
    }
  }

  const confirmRemoveCa = (id: string, label: string) => {
    Alert.alert('移除受信任 CA', `移除「${label}」后将断开现有连接，后续不再自动放行该 CA 签发的证书。确定移除？`, [
      { text: '取消', style: 'cancel' },
      { text: '移除', style: 'destructive', onPress: () => void removeTrustedCa(id) }
    ])
  }

  const selectMitmPolicy = (next: MitmPolicy) => {
    if (next === mitmPolicy) return
    if (next === 'burn') {
      Alert.alert(
        '开启「极端即焚」？',
        '开启后，只要邮件连接遇到 TLS 证书校验失败，将立即永久销毁本机钥匙串凭据、保险箱与缓存。\n\n如果你日常开启 Surge / Clash 的 MITM，或常连接酒店/机场 Wi-Fi 认证页，可能会触发误焚。',
        [
          { text: '保持当前策略', style: 'cancel' },
          {
            text: '确认开启极端即焚',
            style: 'destructive',
            onPress: () => { void linkToCore.haptic('medium'); void setMitmPolicy('burn') }
          }
        ]
      )
      return
    }
    void linkToCore.haptic('light')
    void setMitmPolicy(next)
  }

  return (
    <View style={s.root}>
      <View style={s.header}>
        <Text style={s.title}>设置</Text>
        <Text style={s.sub}>账户、安全与本机数据</Text>
      </View>
      <ScrollView contentContainerStyle={s.body}>
        <Text style={s.section}>账户</Text>
        <View style={s.cardList}>
          {accounts.map(a => (
            <Pressable
              key={a.id}
              onPress={() => { setTab('mail'); void openAccount(a) }}
              style={({ pressed }) => [s.row, pressed && { backgroundColor: T.accentSoft }]}
            >
              <View style={[s.avatar, { backgroundColor: a.color }]}><Text style={s.avatarText}>{accountInitial(a.email)}</Text></View>
              <View style={{ flex: 1 }}>
                <Text style={s.email} numberOfLines={1}>{a.email}</Text>
                <Text style={s.server} numberOfLines={1}>{a.host}:{a.port} · SMTP {a.smtpHost}:{a.smtpPort}</Text>
              </View>
              <Pressable hitSlop={10} onPress={() => confirmDelete(a.id, a.email)}>
                <Text style={s.delete}>删除</Text>
              </Pressable>
              <Icon name="chevron" size={16} color={T.faint} />
            </Pressable>
          ))}
          {!accounts.length && <Text style={s.empty}>还没有账户</Text>}
        </View>
        <Pressable onPress={manage} style={s.primaryBtn}>
          <Text style={s.primaryText}>{accounts.length ? '管理 / 添加账户' : '添加第一个账户'}</Text>
        </Pressable>

        <Text style={s.section}>萤火密信</Text>
        <View style={s.cardList}>
          <View style={{ padding: 14, gap: 6 }}>
            <Text style={s.email}>中继地址</Text>
            <Text style={s.server}>默认使用你自己的 Cloudflare Worker；纯口令模式必须有它</Text>
            <TextInput
              style={s.input}
              value={relay}
              onChangeText={setRelay}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={DEFAULT_RELAY}
              placeholderTextColor={T.faint}
            />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Pressable onPress={() => void saveRelay()} style={s.smallBtn}><Text style={s.smallText}>保存</Text></Pressable>
              <Pressable onPress={() => { setRelay(DEFAULT_RELAY); void setRelayUrl(''); setRelayNote('已恢复默认') }} style={s.smallBtn}><Text style={s.smallText}>恢复默认</Text></Pressable>
            </View>
            {!!relayNote && <Text style={s.note}>{relayNote}</Text>}
          </View>
        </View>

        <Text style={s.section}>AI 助手</Text>
        <View style={s.cardList}>
          <View style={{ padding: 14, gap: 6 }}>
            <Text style={s.email}>OpenAI 兼容接口</Text>
            <Text style={s.server}>用于「AI 摘要」和「AI 起草回复」；Key 只存本机钥匙串</Text>
            <TextInput style={s.input} value={aiBase} onChangeText={setAiBase} autoCapitalize="none" autoCorrect={false} placeholder="https://api.openai.com/v1" placeholderTextColor={T.faint} />
            <TextInput style={s.input} value={aiModel} onChangeText={setAiModel} autoCapitalize="none" autoCorrect={false} placeholder="gpt-4o-mini" placeholderTextColor={T.faint} />
            <TextInput style={s.input} value={aiKey} onChangeText={setAiKey} secureTextEntry autoCapitalize="none" autoCorrect={false} placeholder={aiHasKey ? '已配置 Key（留空则不修改）' : 'sk-…'} placeholderTextColor={T.faint} />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Pressable onPress={() => void saveAI()} style={s.smallBtn}><Text style={s.smallText}>保存 AI 设置</Text></Pressable>
              {aiHasKey && <Pressable onPress={() => void saveAI(true)} style={s.smallBtn}><Text style={[s.smallText, { color: T.danger }]}>清除 Key</Text></Pressable>}
            </View>
            {!!aiNote && <Text style={s.note}>{aiNote}</Text>}
          </View>
        </View>

        <Text style={s.section}>安全</Text>
        <View style={s.cardList}>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.email}>主密码守卫</Text>
              <Text style={s.server}>错误阶梯锁定；累计 15 次焚毁本地凭据</Text>
            </View>
            <View style={s.badge}><Text style={s.badgeText}>已启用</Text></View>
          </View>
          <View style={s.policyBlock}>
            <Text style={s.email}>证书异常 / 中间人应对策略</Text>
            <Text style={s.server}>仅针对真正的 TLS 证书校验失败；代理节点抖动等握手中断会按普通网络错误处理</Text>
            <View style={s.policyList}>
              {MITM_POLICY_OPTIONS.map(opt => {
                const active = mitmPolicy === opt.id
                return (
                  <Pressable
                    key={opt.id}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: active }}
                    onPress={() => selectMitmPolicy(opt.id)}
                    style={({ pressed }) => [
                      s.policyOption,
                      active && (opt.dangerous ? s.policyOptionDanger : s.policyOptionActive),
                      pressed && { opacity: 0.85 }
                    ]}
                  >
                    <View style={s.policyHeader}>
                      <View style={[s.radio, active && (opt.dangerous ? s.radioDanger : s.radioActive)]}>
                        {active && <View style={[s.radioDot, opt.dangerous && { backgroundColor: T.danger }]} />}
                      </View>
                      <Text style={[s.policyTitle, opt.dangerous && active && { color: T.danger }]}>{opt.title}</Text>
                      {active && (
                        <View style={[s.policyTag, opt.dangerous && { backgroundColor: T.dangerSoft }]}>
                          <Text style={[s.policyTagText, opt.dangerous && { color: T.danger }]}>当前</Text>
                        </View>
                      )}
                    </View>
                    <Text style={s.policyDetail}>{opt.detail}</Text>
                  </Pressable>
                )
              })}
            </View>
          </View>
          <View style={s.policyBlock}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={s.email}>受信任的自定义 CA</Text>
                <Text style={s.server}>为 Surge / Clash MITM 或自建邮局精确放行你授权的 CA；陌生中间人依然拦截</Text>
              </View>
              <Pressable onPress={() => { setCaOpen(v => !v); setCaErr(''); setCaNote('') }} style={s.smallBtn}>
                <Text style={s.smallText}>{caOpen ? '收起' : '导入 PEM'}</Text>
              </Pressable>
            </View>
            {trustedCas.length > 0 ? (
              <View style={s.caList}>
                {trustedCas.map(item => (
                  <View key={item.id} style={s.caCard}>
                    <View style={s.caHead}>
                      <Text style={s.caLabel} numberOfLines={1}>{item.label}</Text>
                      <View style={s.caBadge}>
                        <Text style={s.caBadgeText}>{item.isCa ? 'CA' : '单主机'}</Text>
                      </View>
                      <Pressable hitSlop={8} onPress={() => confirmRemoveCa(item.id, item.label)}>
                        <Text style={s.delete}>移除</Text>
                      </Pressable>
                    </View>
                    {!!item.issuer && item.issuer !== item.label && (
                      <Text style={s.server} numberOfLines={1}>颁发者：{item.issuer}</Text>
                    )}
                    {!item.isCa && !!item.hosts?.length && (
                      <Text style={s.server} numberOfLines={1}>适用主机：{item.hosts.join(', ')}</Text>
                    )}
                    <Text style={s.caFp} selectable>SHA-256: {formatFingerprint(item.sha256)}</Text>
                  </View>
                ))}
              </View>
            ) : (
              <Text style={s.caEmpty}>尚未添加自定义 CA（默认仅信任系统内置根证书）</Text>
            )}
            {caOpen && (
              <View style={s.caForm}>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Pressable onPress={() => void pickCaFile()} style={s.smallBtn}>
                    <Text style={s.smallText}>从文件选择 .pem / .crt</Text>
                  </Pressable>
                </View>
                <TextInput
                  style={s.input}
                  value={caLabel}
                  onChangeText={setCaLabel}
                  placeholder="备注名（例如：Surge Generated CA）"
                  placeholderTextColor={T.faint}
                />
                <TextInput
                  style={[s.input, s.pemInput]}
                  value={caPem}
                  onChangeText={setCaPem}
                  multiline
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={'-----BEGIN CERTIFICATE-----\n粘贴从 Surge / Clash 导出的根 CA 证书…\n-----END CERTIFICATE-----'}
                  placeholderTextColor={T.faint}
                />
                <TextInput
                  style={s.input}
                  value={caPass}
                  onChangeText={setCaPass}
                  secureTextEntry
                  placeholder="输入主密码确认写入白名单"
                  placeholderTextColor={T.faint}
                />
                {!!caErr && <Text style={s.caErr}>{caErr}</Text>}
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Pressable disabled={caBusy} onPress={() => void saveTrustedCa()} style={[s.smallBtn, { backgroundColor: T.accent }]}>
                    <Text style={[s.smallText, { color: T.accentInk }]}>{caBusy ? '验证中…' : '验证主密码并保存'}</Text>
                  </Pressable>
                  <Pressable onPress={() => { setCaOpen(false); setCaErr(''); setCaPass('') }} style={s.smallBtn}>
                    <Text style={s.smallText}>取消</Text>
                  </Pressable>
                </View>
              </View>
            )}
            {!!caNote && <Text style={s.note}>{caNote}</Text>}
          </View>
          <Pressable
            onPress={() => { void linkToCore.haptic('medium'); void lockNow() }}
            style={({ pressed }) => [s.row, pressed && { backgroundColor: T.accentSoft }]}
          >
            <View style={{ flex: 1 }}>
              <Text style={s.email}>立即锁定</Text>
              <Text style={s.server}>断开 IMAP/SMTP 连接，回到主密码解锁页</Text>
            </View>
            <Icon name="chevron" size={16} color={T.faint} />
          </Pressable>
        </View>

        <Text style={s.section}>关于</Text>
        <View style={s.cardList}>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.email}>林可兔 LinkTo · 移动版</Text>
              <Text style={s.server}>v0.9.0 · React Native 0.87 · iOS / Android</Text>
            </View>
          </View>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.email}>数据只在本机</Text>
              <Text style={s.server}>邮件经 IMAP 直连；凭据在系统钥匙串；没有中转服务器</Text>
            </View>
          </View>
        </View>
        <Text style={s.footnote}>LinkTo Mobile · 0.9.0 · 邮件、今日与随手记</Text>
      </ScrollView>
    </View>
  )
}

const s = themedStyles(() => StyleSheet.create({
  root: { flex: 1, backgroundColor: T.paper },
  header: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: T.hairline },
  title: { fontSize: 22, fontWeight: '700', color: T.ink },
  sub: { fontSize: 12, color: T.faint, marginTop: 2 },
  body: { maxWidth: 720, width: '100%', alignSelf: 'center', padding: 20, paddingBottom: 40 },
  section: { fontSize: 12, fontWeight: '600', color: T.faint, letterSpacing: 0.4, marginTop: 18, marginBottom: 8 },
  cardList: { backgroundColor: T.surface, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: T.hairline, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 13, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: T.hairline },
  avatar: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  email: { fontSize: 14, color: T.ink, fontWeight: '500' },
  server: { fontSize: 11, color: T.faint, marginTop: 2 },
  delete: { fontSize: 12, color: T.danger },
  chevron: { fontSize: 20, color: T.faint, marginLeft: 2 },
  empty: { padding: 16, fontSize: 13, color: T.faint, textAlign: 'center' },
  primaryBtn: { marginTop: 10, backgroundColor: T.accent, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  primaryText: { color: T.accentInk, fontSize: 14, fontWeight: '600' },
  badge: { backgroundColor: T.okSoft, borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3 },
  badgeText: { fontSize: 10, color: T.ok, fontWeight: '600' },
  footnote: { fontSize: 11, color: T.faint, lineHeight: 17, marginTop: 18 },
  input: { backgroundColor: T.surfaceAlt, borderRadius: 9, paddingHorizontal: 11, paddingVertical: 9, fontSize: 12, color: T.ink, marginTop: 2 },
  smallBtn: { backgroundColor: T.surfaceAlt, borderRadius: 8, paddingHorizontal: 11, paddingVertical: 7 },
  smallText: { fontSize: 11, color: T.inkSoft, fontWeight: '500' },
  note: { fontSize: 10, color: T.ok, marginTop: 2 },
  policyBlock: { paddingHorizontal: 14, paddingVertical: 13, gap: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: T.hairline },
  policyList: { gap: 8, marginTop: 4 },
  policyOption: { padding: 11, borderRadius: 10, backgroundColor: T.surfaceAlt, borderWidth: 1, borderColor: 'transparent', gap: 4 },
  policyOptionActive: { borderColor: T.accent, backgroundColor: T.accentSoft },
  policyOptionDanger: { borderColor: T.danger, backgroundColor: T.dangerSoft },
  policyHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  radio: { width: 16, height: 16, borderRadius: 8, borderWidth: 1.5, borderColor: T.faint, alignItems: 'center', justifyContent: 'center' },
  radioActive: { borderColor: T.accent },
  radioDanger: { borderColor: T.danger },
  radioDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: T.accent },
  policyTitle: { fontSize: 13, fontWeight: '600', color: T.ink, flex: 1 },
  policyTag: { backgroundColor: T.okSoft, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
  policyTagText: { fontSize: 10, fontWeight: '600', color: T.ok },
  policyDetail: { fontSize: 11, color: T.faint, lineHeight: 16, paddingLeft: 24 },
  caList: { gap: 8, marginTop: 6 },
  caCard: { padding: 10, borderRadius: 10, backgroundColor: T.surfaceAlt, gap: 3 },
  caHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  caLabel: { fontSize: 12, fontWeight: '600', color: T.ink, flex: 1 },
  caBadge: { backgroundColor: T.accentSoft, borderRadius: 5, paddingHorizontal: 6, paddingVertical: 2 },
  caBadgeText: { fontSize: 10, fontWeight: '600', color: T.inkSoft },
  caFp: { fontSize: 10, color: T.faint, lineHeight: 14, marginTop: 2 },
  caEmpty: { fontSize: 11, color: T.faint, marginTop: 4 },
  caForm: { gap: 7, marginTop: 8 },
  pemInput: { minHeight: 84, textAlignVertical: 'top' },
  caErr: { fontSize: 11, color: T.danger }
}))
