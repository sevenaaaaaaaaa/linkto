import { useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { themedStyles, T } from '../theme'
import { useMail } from '../store/mail'
import { formatFingerprint } from '../security/trusted-ca'
import { linkToCore } from '../native/LinkToCore'
import { Icon } from './Icon'
import { notice } from './Notice'

/**
 * TLS 证书异常安全熔断横幅（'block' 策略下触发）：
 * 告知用户已阻止发送凭据、本地数据完好；若探针读取到了证书指纹，支持经主密码验证后精确放行。
 */
export function SecurityAlertBanner() {
  const alert = useMail(s => s.securityAlert)
  const dismiss = useMail(s => s.dismissSecurityAlert)
  const setTab = useMail(s => s.setTab)
  const trustCaWithPassword = useMail(s => s.trustCaWithPassword)
  const refresh = useMail(s => s.refresh)

  const [trustOpen, setTrustOpen] = useState(false)
  const [label, setLabel] = useState('')
  const [masterPass, setMasterPass] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  if (!alert) return null

  const cert = alert.peerCert

  const submitTrust = async () => {
    if (!cert || busy) return
    if (!masterPass) { setErr('请输入主密码以确认授权'); return }
    setBusy(true)
    setErr('')
    try {
      const problem = await trustCaWithPassword(masterPass, {
        pem: cert.pem,
        label: label.trim() || cert.issuer || alert.host,
        subject: cert.subject,
        issuer: cert.issuer,
        isCa: cert.isCa,
        ...(cert.isCa ? {} : { hosts: [alert.host] })
      })
      if (problem) {
        setErr(problem)
        return
      }
      await linkToCore.haptic('light')
      setTrustOpen(false)
      setMasterPass('')
      setLabel('')
      dismiss()
      notice('已加入受信任证书白名单，正在重新连接…')
      if (alert.protocol === 'IMAP') {
        void refresh()
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={s.wrap} accessibilityRole="alert">
      <View style={s.head}>
        <Icon name="shield" size={16} color={T.warn} />
        <Text style={s.title}>安全熔断 · 已阻止 {alert.protocol} 连接</Text>
      </View>
      <Text style={s.body}>
        与 {alert.host}:{alert.port} 的 TLS 证书校验失败，已立即切断连接、未发送凭据，本地数据完好。
      </Text>
      {cert ? (
        <View style={s.certBox}>
          <View style={s.certRow}>
            <Text style={s.certMeta} numberOfLines={1}>颁发者：{cert.issuer || '未知'}</Text>
            <View style={s.certBadge}>
              <Text style={s.certBadgeText}>{cert.isCa ? 'CA 证书' : `单主机 · ${alert.host}`}</Text>
            </View>
          </View>
          <Text style={s.certFpLabel}>SHA-256 指纹（请与你的 Surge / Clash CA 核对）：</Text>
          <Text style={s.certFp} selectable>{formatFingerprint(cert.sha256)}</Text>
        </View>
      ) : null}
      <Text style={s.hint}>
        {cert
          ? '若确认这是你自己开启的 Surge / Clash CA，可点下方验证主密码加入白名单；否则请在代理中排除 993 / 465 / 587 端口或切换网络。'
          : '如正在使用 Surge / Clash 并开启了 MITM，请将邮件域名或 993 / 465 / 587 端口排除在 MITM 之外，或在「安全设置」导入你的根 CA。'}
      </Text>
      <Text style={s.detail} numberOfLines={2} selectable>{alert.detail}</Text>

      {trustOpen && cert ? (
        <View style={s.trustForm}>
          <TextInput
            style={s.input}
            value={label}
            onChangeText={setLabel}
            placeholder={`备注名（默认：${cert.issuer || alert.host}）`}
            placeholderTextColor={T.faint}
          />
          <TextInput
            style={s.input}
            value={masterPass}
            onChangeText={setMasterPass}
            secureTextEntry
            placeholder="输入主密码确认信任此证书"
            placeholderTextColor={T.faint}
            onSubmitEditing={() => void submitTrust()}
          />
          {!!err && <Text style={s.err}>{err}</Text>}
          <View style={s.actions}>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void submitTrust()}
              style={({ pressed }) => [s.btnPrimary, (pressed || busy) && { opacity: 0.7 }]}
            >
              <Text style={s.btnPrimaryText}>{busy ? '验证中…' : '验证主密码并信任'}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => { setTrustOpen(false); setErr(''); setMasterPass('') }}
              style={({ pressed }) => [s.btnGhost, pressed && { opacity: 0.7 }]}
            >
              <Text style={s.btnGhostText}>取消</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={s.actions}>
          {cert ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => { setTrustOpen(true); setErr('') }}
              style={({ pressed }) => [s.btnPrimary, pressed && { opacity: 0.7 }]}
            >
              <Text style={s.btnPrimaryText}>信任此证书</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => { dismiss(); setTab('settings') }}
            style={({ pressed }) => [s.btn, pressed && { opacity: 0.7 }]}
          >
            <Text style={s.btnText}>安全策略设置</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={dismiss}
            style={({ pressed }) => [s.btnGhost, pressed && { opacity: 0.7 }]}
          >
            <Text style={s.btnGhostText}>我知道了</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
}

const s = themedStyles(() => StyleSheet.create({
  wrap: {
    marginHorizontal: 14,
    marginTop: 10,
    marginBottom: 4,
    padding: 12,
    borderRadius: 12,
    backgroundColor: T.warnSoft,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: T.warn,
    gap: 5
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { fontSize: 13, fontWeight: '700', color: T.warn },
  body: { fontSize: 12, color: T.ink, lineHeight: 17 },
  certBox: {
    backgroundColor: T.surface,
    borderRadius: 8,
    padding: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: T.hairline,
    gap: 4
  },
  certRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  certMeta: { fontSize: 11, fontWeight: '600', color: T.ink, flex: 1 },
  certBadge: { backgroundColor: T.accentSoft, borderRadius: 5, paddingHorizontal: 6, paddingVertical: 2 },
  certBadgeText: { fontSize: 10, color: T.inkSoft, fontWeight: '600' },
  certFpLabel: { fontSize: 10, color: T.faint },
  certFp: { fontSize: 10, color: T.inkSoft, lineHeight: 15, fontVariant: ['tabular-nums'] },
  hint: { fontSize: 11, color: T.inkSoft, lineHeight: 16 },
  detail: { fontSize: 10, color: T.faint, lineHeight: 14 },
  trustForm: { gap: 6, marginTop: 4 },
  input: {
    backgroundColor: T.surface,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: T.hairline,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12,
    color: T.ink
  },
  err: { fontSize: 11, color: T.danger },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  btnPrimary: { backgroundColor: T.accent, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 },
  btnPrimaryText: { fontSize: 11, fontWeight: '600', color: T.accentInk },
  btn: { backgroundColor: T.surface, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: T.hairline },
  btnText: { fontSize: 11, fontWeight: '600', color: T.ink },
  btnGhost: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  btnGhostText: { fontSize: 11, color: T.inkSoft, fontWeight: '500' }
}))
