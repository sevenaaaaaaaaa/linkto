package com.linktomobile

import android.content.Context
import android.content.Intent
import android.content.ClipData
import android.app.AlarmManager
import android.app.Activity
import android.provider.OpenableColumns
import com.facebook.react.bridge.BaseActivityEventListener
import android.app.NotificationManager
import android.os.Build
import android.net.Uri
import android.provider.Settings
import com.facebook.react.bridge.Arguments
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import java.io.File
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.InputStreamReader
import java.net.InetSocketAddress
import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import android.util.Base64

/**
 * LinkToCore —— 移动端原生能力模块（v0.3.0 原生改造）
 *
 * 全部安全原语走平台原生实现，不再经过 JS 层软实现：
 *  - sha256Hex     : java.security.MessageDigest（SHA-256）
 *  - randomB64     : java.security.SecureRandom（密码学安全随机，替代 Math.random）
 *  - pbkdf2Hex     : PBKDF2WithHmacSHA256（守卫验证器 KDF，抗离线暴力）
 *  - haptic        : VibrationEffect.createPredefined 平台原生触感（点击/重击/告警）
 */
class LinkToCoreModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {

  override fun getName(): String = "LinkToCore"

  private val mainHandler = Handler(Looper.getMainLooper())
  private var backupPromise: Promise? = null
  private val backupRequest = 42671
  init {
    ctx.addActivityEventListener(object : BaseActivityEventListener() {
      override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != backupRequest) return
        val pending = backupPromise ?: return
        backupPromise = null
        if (resultCode != Activity.RESULT_OK || data?.data == null) { pending.resolve(null); return }
        val uri = data.data!!
        Thread {
          try {
            var name = "LinkTo.lkbak"
            ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
              if (cursor.moveToFirst()) {
                val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (nameIndex >= 0) name = cursor.getString(nameIndex) ?: name
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex) && cursor.getLong(sizeIndex) > 32 * 1024 * 1024) error("备份超过 32 MB，请在电脑按类别重新导出")
              }
            }
            val bytes = ctx.contentResolver.openInputStream(uri)?.use { stream ->
              val output = java.io.ByteArrayOutputStream(); val buffer = ByteArray(8192)
              while (true) { val n = stream.read(buffer); if (n < 0) break; if (output.size() + n > 32 * 1024 * 1024) error("备份超过 32 MB"); output.write(buffer, 0, n) }
              output.toByteArray()
            } ?: error("无法读取所选备份")
            pending.resolve(Arguments.createMap().apply { putString("name", name); putString("text", bytes.toString(Charsets.UTF_8)) })
          } catch (e: Exception) { pending.reject("BACKUP_READ", e.message, e) }
        }.start()
      }
    })
  }
  @ReactMethod
  fun pickBackup(promise: Promise) {
    mainHandler.post {
      if (backupPromise != null) { promise.reject("BACKUP_BUSY", "请先完成当前文件选择"); return@post }
      val activity = ctx.currentActivity
      if (activity == null) { promise.reject("BACKUP_VIEW", "请回到应用后重试"); return@post }
      backupPromise = promise
      try { activity.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply { addCategory(Intent.CATEGORY_OPENABLE); type = "*/*" }, backupRequest) }
      catch (e: Exception) { backupPromise = null; promise.reject("BACKUP_PICK", e.message, e) }
    }
  }

  @ReactMethod
  fun scheduleReminder(id: String, title: String, at: Double, promise: Promise) {
    try {
      if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) { promise.reject("REMINDER_PERMISSION", "请在系统设置中允许 LinkTo 通知"); return }
      ReminderReceiver.channel(ctx)
      ctx.getSharedPreferences("linkto.reminders", Context.MODE_PRIVATE).edit().putLong(id, at.toLong()).apply()
      ReminderReceiver.schedule(ctx, id, at.toLong())
      promise.resolve(true)
    } catch (e: Exception) { promise.reject("REMINDER_ERR", e.message, e) }
  }

  @ReactMethod
  fun cancelReminder(id: String, promise: Promise) {
    (ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(ReminderReceiver.pending(ctx, id))
    ctx.getSharedPreferences("linkto.reminders", Context.MODE_PRIVATE).edit().remove(id).apply()
    NotificationManagerCompat.from(ctx).cancel(id, 1)
    promise.resolve(true)
  }

  @ReactMethod
  fun cancelAllReminders(promise: Promise) {
    val prefs = ctx.getSharedPreferences("linkto.reminders", Context.MODE_PRIVATE)
    for (id in prefs.all.keys) (ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(ReminderReceiver.pending(ctx, id))
    prefs.edit().clear().apply()
    ctx.getSharedPreferences("linkto.navigation", Context.MODE_PRIVATE).edit().clear().apply()
    NotificationManagerCompat.from(ctx).cancelAll()
    promise.resolve(true)
  }

  @ReactMethod
  fun takeReminder(promise: Promise) {
    val prefs = ctx.getSharedPreferences("linkto.navigation", Context.MODE_PRIVATE)
    val id = prefs.getString("workItemId", null)
    prefs.edit().remove("workItemId").apply()
    promise.resolve(id)
  }

  @ReactMethod
  fun reminderStatus(promise: Promise) {
    val status = Arguments.createMap()
    status.putBoolean("authorized", NotificationManagerCompat.from(ctx).areNotificationsEnabled())
    status.putBoolean("exact", Build.VERSION.SDK_INT < 31 || (ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager).canScheduleExactAlarms())
    promise.resolve(status)
  }

  @ReactMethod
  fun openReminderSettings(promise: Promise) {
    val intent = if (Build.VERSION.SDK_INT >= 31) Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + ctx.packageName)) else Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    ctx.startActivity(intent); promise.resolve(true)
  }

  @ReactMethod
  fun clearAttachments(promise: Promise) {
    File(ctx.cacheDir, "attachments").deleteRecursively()
    promise.resolve(true)
  }

  @ReactMethod
  fun openAttachment(filename: String, data: String, type: String, share: Boolean, promise: Promise) {
    try {
      val bytes = Base64.decode(data, Base64.DEFAULT)
      if (bytes.size > 15 * 1024 * 1024) throw IllegalArgumentException("附件超过 15MB")
      val root = File(ctx.cacheDir, "attachments").apply { mkdirs() }
      root.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 86400000 }?.forEach { it.deleteRecursively() }
      val folder = File(root, java.util.UUID.randomUUID().toString()).apply { mkdirs() }
      val safeName = File(filename).name.takeIf { it.isNotBlank() && it != "." && it != ".." } ?: "attachment.bin"
      val file = File(folder, safeName).apply { writeBytes(bytes) }
      val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".attachments", file)
      val intent = Intent(if (share) Intent.ACTION_SEND else Intent.ACTION_VIEW).apply {
        setDataAndType(uri, type.ifBlank { "application/octet-stream" })
        if (share) putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri("附件", uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      mainHandler.post {
        try { ctx.startActivity(if (share) Intent.createChooser(intent, "保存或分享附件").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) else intent); promise.resolve(true) }
        catch (e: Exception) { promise.reject("ATTACHMENT_VIEW", "未找到可打开附件的应用，可尝试分享保存", e) }
      }
    } catch (e: Exception) { promise.reject("ATTACHMENT_ERR", e.message, e) }
  }

  @ReactMethod
  fun sha256Hex(msg: String, promise: Promise) {
    try {
      val md = MessageDigest.getInstance("SHA-256")
      val digest = md.digest(msg.toByteArray(Charsets.UTF_8))
      promise.resolve(digest.joinToString("") { "%02x".format(it) })
    } catch (e: Exception) {
      promise.reject("SHA256_ERR", e.message, e)
    }
  }

  @ReactMethod
  fun randomB64(len: Int, promise: Promise) {
    try {
      val n = len.coerceIn(16, 1024)
      val bytes = ByteArray(n)
      SecureRandom().nextBytes(bytes)
      promise.resolve(Base64.encodeToString(bytes, Base64.NO_WRAP))
    } catch (e: Exception) {
      promise.reject("RANDOM_ERR", e.message, e)
    }
  }

  @ReactMethod
  fun pbkdf2Hex(password: String, salt: String, iterations: Int, promise: Promise) {
    try {
      val iters = iterations.coerceIn(10_000, 1_000_000)
      val spec = PBEKeySpec(password.toCharArray(), salt.toByteArray(Charsets.UTF_8), iters, 256)
      val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
      val key = factory.generateSecret(spec).encoded
      promise.resolve(key.joinToString("") { "%02x".format(it) })
    } catch (e: Exception) {
      promise.reject("PBKDF2_ERR", e.message, e)
    }
  }

  @ReactMethod
  fun inspectTlsPeer(
    host: String,
    port: Int,
    trustedCaPems: ReadableArray?,
    startTls: String?,
    timeoutMs: Int,
    promise: Promise
  ) {
    if (host.isBlank() || port <= 0 || port > 65535) {
      promise.reject("TLS_PROBE_ARGS", "无效的主机或端口")
      return
    }
    val pems = mutableListOf<String>()
    if (trustedCaPems != null) {
      for (i in 0 until trustedCaPems.size()) {
        trustedCaPems.getString(i)?.takeIf { it.isNotBlank() }?.let { pems.add(it) }
      }
    }
    val timeout = timeoutMs.coerceIn(2_000, 15_000)

    Thread {
      var rawSocket: Socket? = null
      var sslSocket: SSLSocket? = null
      try {
        var capturedChain: Array<X509Certificate>? = null
        var capturedAuthType = "RSA"
        val captureTm = object : X509TrustManager {
          override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
          override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
          override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            capturedChain = chain
            capturedAuthType = authType.ifBlank { "RSA" }
          }
        }
        val probeCtx = SSLContext.getInstance("TLS")
        probeCtx.init(null, arrayOf<TrustManager>(captureTm), SecureRandom())

        rawSocket = Socket()
        rawSocket.connect(InetSocketAddress(host, port), timeout)
        rawSocket.soTimeout = timeout

        if (startTls == "smtp") {
          val reader = BufferedReader(InputStreamReader(rawSocket.getInputStream(), Charsets.ISO_8859_1))
          val writer = rawSocket.getOutputStream()
          fun readSmtpResponse(): Int {
            var code = 0
            while (true) {
              val line = reader.readLine() ?: error("SMTP 探针提前断开")
              if (line.length >= 4 && line[3] == ' ') {
                code = line.substring(0, 3).toIntOrNull() ?: 0
                break
              }
            }
            return code
          }
          if (readSmtpResponse() != 220) error("SMTP 服务器拒绝连接")
          writer.write("EHLO linkto.mobile\r\n".toByteArray(Charsets.ISO_8859_1))
          writer.flush()
          if (readSmtpResponse() != 250) error("SMTP EHLO 失败")
          writer.write("STARTTLS\r\n".toByteArray(Charsets.ISO_8859_1))
          writer.flush()
          if (readSmtpResponse() != 220) error("SMTP STARTTLS 被拒绝")
        }

        val wrapped = probeCtx.socketFactory.createSocket(rawSocket, host, port, true) as SSLSocket
        sslSocket = wrapped
        wrapped.soTimeout = timeout
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
          val params = wrapped.sslParameters
          params.serverNames = listOf(SNIHostName(host))
          wrapped.sslParameters = params
        }
        wrapped.startHandshake()
        val session = wrapped.session
        val chain = capturedChain ?: (session.peerCertificates.filterIsInstance<X509Certificate>().toTypedArray())

        val md = MessageDigest.getInstance("SHA-256")
        fun certSha256(c: X509Certificate): String =
          md.digest(c.encoded).joinToString("") { "%02x".format(it) }
        fun certPem(c: X509Certificate): String {
          val b64 = Base64.encodeToString(c.encoded, Base64.NO_WRAP).chunked(64).joinToString("\n")
          return "-----BEGIN CERTIFICATE-----\n$b64\n-----END CERTIFICATE-----"
        }
        fun extractName(dn: String): String {
          val parts = dn.split(Regex(",(?=(?:[^\"]*\"[^\"]*\")*[^\"]*$)"))
          val map = parts.mapNotNull {
            val kv = it.split("=", limit = 2)
            if (kv.size == 2) kv[0].trim().uppercase() to kv[1].trim() else null
          }.toMap()
          return map["CN"] ?: map["O"] ?: dn
        }

        val chainArray = Arguments.createArray()
        var leafPem: String? = null
        var leafSha256: String? = null
        chain.forEachIndexed { idx, cert ->
          val sha = certSha256(cert)
          val pem = certPem(cert)
          if (idx == 0) {
            leafPem = pem
            leafSha256 = sha
          }
          chainArray.pushMap(Arguments.createMap().apply {
            putString("subject", extractName(cert.subjectX500Principal.name))
            putString("issuer", extractName(cert.issuerX500Principal.name))
            putString("sha256", sha)
            putString("pem", pem)
            putDouble("validFrom", cert.notBefore.time.toDouble())
            putDouble("validTo", cert.notAfter.time.toDouble())
            putBoolean("isCa", cert.basicConstraints >= 0)
          })
        }

        val hostnameOk = HttpsURLConnection.getDefaultHostnameVerifier().verify(host, session)

        var systemTrusted = false
        if (chain.isNotEmpty() && hostnameOk) {
          try {
            val sysTmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
            sysTmf.init(null as KeyStore?)
            val sysTm = sysTmf.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
            if (sysTm != null) {
              sysTm.checkServerTrusted(chain, capturedAuthType)
              systemTrusted = true
            }
          } catch (_: Exception) {
            systemTrusted = false
          }
        }

        var trustedByCustomCa = false
        var matchedCaSha256: String? = null
        var matchedCaPem: String? = null

        if (!systemTrusted && chain.isNotEmpty() && pems.isNotEmpty()) {
          val cf = CertificateFactory.getInstance("X.509")
          for (caPemStr in pems) {
            try {
              val caCert = cf.generateCertificate(ByteArrayInputStream(caPemStr.toByteArray(Charsets.UTF_8))) as? X509Certificate ?: continue
              val caSha = certSha256(caCert)
              if (hostnameOk) {
                try {
                  val ks = KeyStore.getInstance(KeyStore.getDefaultType())
                  ks.load(null, null)
                  ks.setCertificateEntry("ca", caCert)
                  val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
                  tmf.init(ks)
                  val tm = tmf.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
                  if (tm != null) {
                    tm.checkServerTrusted(chain, capturedAuthType)
                    trustedByCustomCa = true
                    matchedCaSha256 = caSha
                    matchedCaPem = caPemStr
                    break
                  }
                } catch (_: Exception) {
                  // 未作为 CA 链签发匹配，尝试精确叶证书指纹匹配
                }
              }
              if (!trustedByCustomCa && leafSha256 != null && leafSha256 == caSha) {
                try {
                  chain[0].checkValidity()
                  trustedByCustomCa = true
                  matchedCaSha256 = caSha
                  matchedCaPem = leafPem
                  break
                } catch (_: Exception) {
                  // 已过期或未生效，不予放行
                }
              }
            } catch (_: Exception) {
              // 忽略损坏条目
            }
          }
        }

        val result = Arguments.createMap().apply {
          putBoolean("systemTrusted", systemTrusted)
          putBoolean("trustedByCustomCa", trustedByCustomCa)
          putArray("chain", chainArray)
          if (matchedCaSha256 != null) putString("matchedCaSha256", matchedCaSha256)
          if (matchedCaPem != null) putString("matchedCaPem", matchedCaPem)
          if (leafPem != null) putString("leafPem", leafPem)
        }
        promise.resolve(result)
      } catch (e: Exception) {
        promise.resolve(Arguments.createMap().apply {
          putBoolean("systemTrusted", false)
          putBoolean("trustedByCustomCa", false)
          putArray("chain", Arguments.createArray())
          putString("error", e.message ?: "TLS 证书探测失败")
        })
      } finally {
        try { sslSocket?.close() } catch (_: Exception) {}
        try { rawSocket?.close() } catch (_: Exception) {}
      }
    }.start()
  }

  @ReactMethod
  fun haptic(kind: String, promise: Promise) {
    try {
      mainHandler.post {
        try {
          val vm = if (Build.VERSION.SDK_INT >= 31) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager else null
          val vibrator = vm?.defaultVibrator ?: ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
          if (vibrator == null || !vibrator.hasVibrator()) {
            promise.resolve(false)
            return@post
          }
          val effect = when (kind) {
            "heavy" ->
              if (android.os.Build.VERSION.SDK_INT >= 29)
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK)
              else VibrationEffect.createOneShot(30, VibrationEffect.DEFAULT_AMPLITUDE)
            "warn" ->
              if (android.os.Build.VERSION.SDK_INT >= 29)
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_DOUBLE_CLICK)
              else VibrationEffect.createWaveform(longArrayOf(0, 25, 60, 25), -1)
            else ->
              if (android.os.Build.VERSION.SDK_INT >= 29)
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_CLICK)
              else VibrationEffect.createOneShot(8, VibrationEffect.DEFAULT_AMPLITUDE)
          }
          vibrator.vibrate(effect)
          promise.resolve(true)
        } catch (e: Exception) {
          promise.reject("HAPTIC_ERR", e.message, e)
        }
      }
    } catch (e: Exception) {
      promise.reject("HAPTIC_ERR", e.message, e)
    }
  }
}
