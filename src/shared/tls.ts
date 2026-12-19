/** 桌面端受信任自定义 CA / 证书条目（经系统钥匙串 / DPAPI 加密保存） */
export interface DesktopTrustedCa {
  id: string
  label: string
  /** 小写 64 位 SHA-256 指纹 */
  sha256: string
  /** 规范化 PEM */
  pem: string
  subject: string
  issuer: string
  isCa: boolean
  /** 非 CA 单主机证书时限定主机名（小写） */
  hosts?: string[]
  addedAt: number
}

export interface DesktopTlsCertInfo {
  subject: string
  issuer: string
  sha256: string
  pem: string
  validFrom: number
  validTo: number
  isCa: boolean
}

export interface DesktopTlsInspectResult {
  systemTrusted: boolean
  trustedByCustomCa: boolean
  matchedCaSha256?: string
  chain: DesktopTlsCertInfo[]
  error?: string
}
