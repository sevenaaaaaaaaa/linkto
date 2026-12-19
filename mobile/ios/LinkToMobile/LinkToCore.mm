// LinkToCore —— iOS 原生能力模块（v0.3.0 原生改造）
//
// 全部安全原语走平台原生实现，不再经过 JS 层软实现：
//  - sha256Hex  : CommonCrypto CC_SHA256
//  - randomB64  : SecRandomCopyBytes（密码学安全随机，替代 Math.random）
//  - pbkdf2Hex  : CCKeyDerivationPBKDF（PBKDF2-HMAC-SHA256，守卫验证器 KDF）
//  - haptic     : UIImpactFeedbackGenerator / UINotificationFeedbackGenerator

#import <React/RCTBridgeModule.h>
#import <CommonCrypto/CommonCrypto.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <Security/Security.h>
#import <Network/Network.h>
#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>
#import <QuickLook/QuickLook.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

static NSString *hexFromBytes(const uint8_t *bytes, size_t len) {
  NSMutableString *out = [NSMutableString stringWithCapacity:len * 2];
  for (size_t i = 0; i < len; i++) [out appendFormat:@"%02x", bytes[i]];
  return out;
}

static NSString *sha256HexFromData(NSData *data) {
  uint8_t digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  return hexFromBytes(digest, CC_SHA256_DIGEST_LENGTH);
}

static NSString *pemFromDerData(NSData *der) {
  NSString *b64 = [der base64EncodedStringWithOptions:(NSDataBase64Encoding64CharacterLineLength | NSDataBase64EncodingEndLineWithLineFeed)];
  return [NSString stringWithFormat:@"-----BEGIN CERTIFICATE-----\n%@\n-----END CERTIFICATE-----", b64];
}

static SecCertificateRef createSecCertFromPem(NSString *pem) {
  if (!pem.length) return NULL;
  NSMutableString *cleaned = [pem mutableCopy];
  [cleaned replaceOccurrencesOfString:@"-----BEGIN CERTIFICATE-----" withString:@"" options:NSLiteralSearch range:NSMakeRange(0, cleaned.length)];
  [cleaned replaceOccurrencesOfString:@"-----END CERTIFICATE-----" withString:@"" options:NSLiteralSearch range:NSMakeRange(0, cleaned.length)];
  NSData *der = [[NSData alloc] initWithBase64EncodedString:cleaned options:NSDataBase64DecodingIgnoreUnknownCharacters];
  if (!der.length) return NULL;
  return SecCertificateCreateWithData(NULL, (__bridge CFDataRef)der);
}

static BOOL readDerLength(const uint8_t *bytes, NSUInteger total, NSUInteger *offset, NSUInteger *outLen) {
  if (*offset >= total) return NO;
  uint8_t first = bytes[(*offset)++];
  if ((first & 0x80) == 0) {
    *outLen = first;
    return (*offset + *outLen <= total);
  }
  NSUInteger count = first & 0x7F;
  if (count == 0 || count > 4 || *offset + count > total) return NO;
  NSUInteger len = 0;
  for (NSUInteger i = 0; i < count; i++) len = (len << 8) | bytes[(*offset)++];
  *outLen = len;
  return (*offset + *outLen <= total);
}

static NSString *extractDerOidString(NSData *der, const uint8_t *oidBytes, size_t oidLen) {
  const uint8_t *bytes = (const uint8_t *)der.bytes;
  NSUInteger total = der.length;
  if (total < oidLen + 4) return nil;
  for (NSUInteger i = 0; i + oidLen + 2 < total; i++) {
    if (bytes[i] == 0x06 && bytes[i + 1] == oidLen && memcmp(bytes + i + 2, oidBytes, oidLen) == 0) {
      NSUInteger pos = i + 2 + oidLen;
      if (pos >= total) continue;
      uint8_t tag = bytes[pos++];
      if (tag != 0x0C && tag != 0x13 && tag != 0x16 && tag != 0x14 && tag != 0x1E) continue;
      NSUInteger strLen = 0;
      if (!readDerLength(bytes, total, &pos, &strLen) || strLen == 0) continue;
      NSStringEncoding enc = (tag == 0x1E) ? NSUTF16BigEndianStringEncoding : NSUTF8StringEncoding;
      NSString *val = [[NSString alloc] initWithBytes:(bytes + pos) length:strLen encoding:enc];
      if (!val) val = [[NSString alloc] initWithBytes:(bytes + pos) length:strLen encoding:NSISOLatin1StringEncoding];
      if (val.length) return val;
    }
  }
  return nil;
}

static BOOL certHasCaBasicConstraints(NSData *der) {
  // OID 2.5.29.19 (BasicConstraints): 06 03 55 1D 13
  static const uint8_t bcOid[] = { 0x55, 0x1D, 0x13 };
  const uint8_t *bytes = (const uint8_t *)der.bytes;
  NSUInteger total = der.length;
  for (NSUInteger i = 0; i + 8 < total; i++) {
    if (bytes[i] == 0x06 && bytes[i + 1] == 3 && memcmp(bytes + i + 2, bcOid, 3) == 0) {
      NSUInteger pos = i + 5;
      // Optional critical BOOLEAN (01 01 xx)
      if (pos + 3 <= total && bytes[pos] == 0x01 && bytes[pos + 1] == 0x01) pos += 3;
      // Encapsulated OCTET STRING (04)
      if (pos >= total || bytes[pos++] != 0x04) continue;
      NSUInteger octLen = 0;
      if (!readDerLength(bytes, total, &pos, &octLen)) continue;
      // Inner SEQUENCE (30)
      if (pos >= total || bytes[pos++] != 0x30) continue;
      NSUInteger seqLen = 0;
      if (!readDerLength(bytes, total, &pos, &seqLen)) continue;
      if (seqLen >= 3 && pos + 3 <= total && bytes[pos] == 0x01 && bytes[pos + 1] == 0x01 && bytes[pos + 2] != 0x00) {
        return YES;
      }
      return NO;
    }
  }
  return NO;
}

static NSDictionary *secCertToDict(SecCertificateRef cert, BOOL fallbackIsCa) {
  NSData *der = CFBridgingRelease(SecCertificateCopyData(cert));
  if (!der.length) return nil;
  NSString *sha256 = sha256HexFromData(der);
  NSString *pem = pemFromDerData(der);

  CFStringRef cnRef = NULL;
  NSString *subject = nil;
  if (SecCertificateCopyCommonName(cert, &cnRef) == errSecSuccess && cnRef) {
    subject = CFBridgingRelease(cnRef);
  }
  if (!subject.length) {
    subject = CFBridgingRelease(SecCertificateCopySubjectSummary(cert)) ?: @"";
  }

  static const uint8_t oidCN[] = { 0x55, 0x04, 0x03 };
  static const uint8_t oidO[]  = { 0x55, 0x04, 0x0A };
  NSData *issuerDer = CFBridgingRelease(SecCertificateCopyNormalizedIssuerSequence(cert));
  NSString *issuer = issuerDer ? (extractDerOidString(issuerDer, oidCN, sizeof(oidCN)) ?: extractDerOidString(issuerDer, oidO, sizeof(oidO))) : nil;
  if (!issuer.length) issuer = subject;

  BOOL isCa = certHasCaBasicConstraints(der) || fallbackIsCa;
  return @{
    @"subject": subject ?: @"",
    @"issuer": issuer ?: @"",
    @"sha256": sha256,
    @"pem": pem,
    @"validFrom": @(0),
    @"validTo": @(0),
    @"isCa": @(isCa)
  };
}

@interface LinkToAttachmentPreview : QLPreviewController <QLPreviewControllerDataSource>
@property(nonatomic, strong) NSURL *attachmentURL;
@end
@implementation LinkToAttachmentPreview
- (NSInteger)numberOfPreviewItemsInPreviewController:(QLPreviewController *)controller { return 1; }
- (id<QLPreviewItem>)previewController:(QLPreviewController *)controller previewItemAtIndex:(NSInteger)index { return self.attachmentURL; }
@end

@interface LinkToBackupPicker : NSObject <UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate>
@property(nonatomic, copy) RCTPromiseResolveBlock resolve;
@property(nonatomic, copy) RCTPromiseRejectBlock reject;
@property(nonatomic) BOOL completed;
@end
static LinkToBackupPicker *activeBackupPicker;
@implementation LinkToBackupPicker
- (void)finish:(id)value error:(NSString *)error {
  if (self.completed) return;
  self.completed = YES;
  if (error) self.reject(@"BACKUP_READ", error, nil); else self.resolve(value);
  self.resolve = nil; self.reject = nil;
  if (activeBackupPicker == self) activeBackupPicker = nil;
}
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller { [self finish:[NSNull null] error:nil]; }
- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController { [self finish:[NSNull null] error:nil]; }
- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
  NSURL *url = urls.firstObject;
  if (!url) { [self finish:[NSNull null] error:nil]; return; }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    BOOL scoped = [url startAccessingSecurityScopedResource];
    __block NSData *data = nil; __block NSError *readError = nil;
    NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
    NSError *coordinateError = nil;
    [coordinator coordinateReadingItemAtURL:url options:0 error:&coordinateError byAccessor:^(NSURL *readURL) {
      NSNumber *size = nil; [readURL getResourceValue:&size forKey:NSURLFileSizeKey error:&readError];
      if (size.unsignedLongLongValue > 32 * 1024 * 1024) { readError = [NSError errorWithDomain:@"LinkToBackup" code:1 userInfo:@{NSLocalizedDescriptionKey:@"备份超过 32 MB，请在电脑按类别重新导出"}]; return; }
      data = [NSData dataWithContentsOfURL:readURL options:NSDataReadingMappedIfSafe error:&readError];
    }];
    if (scoped) [url stopAccessingSecurityScopedResource];
    NSString *text = data && data.length <= 32 * 1024 * 1024 ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
    if (!text) { [self finish:nil error:readError.localizedDescription ?: coordinateError.localizedDescription ?: @"无法读取备份，请确认文件已从云端下载且小于 32 MB"]; return; }
    [self finish:@{@"name":url.lastPathComponent, @"text":text} error:nil];
  });
}
@end

@interface LinkToCore : NSObject <RCTBridgeModule>
@end

@implementation LinkToCore

RCT_EXPORT_MODULE(LinkToCore)

RCT_EXPORT_METHOD(pickBackup:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  dispatch_async(dispatch_get_main_queue(), ^{
    if (activeBackupPicker) { reject(@"BACKUP_BUSY", @"请先完成当前文件选择", nil); return; }
    UIViewController *presenter = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
      if ([scene isKindOfClass:UIWindowScene.class] && scene.activationState == UISceneActivationStateForegroundActive) {
        for (UIWindow *window in ((UIWindowScene *)scene).windows) if (window.isKeyWindow) { presenter = window.rootViewController; break; }
      }
      if (presenter) break;
    }
    while (presenter.presentedViewController) presenter = presenter.presentedViewController;
    if (!presenter) { reject(@"BACKUP_VIEW", @"请回到应用后重试", nil); return; }
    LinkToBackupPicker *handler = [LinkToBackupPicker new]; handler.resolve = resolve; handler.reject = reject; activeBackupPicker = handler;
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypeData] asCopy:YES];
    picker.allowsMultipleSelection = NO; picker.delegate = handler;
    picker.presentationController.delegate = handler;
    [presenter presentViewController:picker animated:YES completion:^{ picker.presentationController.delegate = handler; }];
  });
}

RCT_EXPORT_METHOD(clearAttachments:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:@"linkto-attachments"];
  [[NSFileManager defaultManager] removeItemAtPath:directory error:nil];
  resolve(@YES);
}

RCT_EXPORT_METHOD(openAttachment:(NSString *)filename data:(NSString *)base64 type:(NSString *)mime share:(BOOL)share resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  NSData *data = [[NSData alloc] initWithBase64EncodedString:base64 options:0];
  if (!data || data.length > 15 * 1024 * 1024) { reject(@"ATTACHMENT_SIZE", @"附件无效或超过 15MB", nil); return; }
  NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:@"linkto-attachments"];
  NSFileManager *manager = [NSFileManager defaultManager];
  for (NSString *entry in [manager contentsOfDirectoryAtPath:root error:nil]) {
    NSString *path = [root stringByAppendingPathComponent:entry];
    NSDate *created = [manager attributesOfItemAtPath:path error:nil][NSFileCreationDate];
    if (created && -created.timeIntervalSinceNow > 86400) [manager removeItemAtPath:path error:nil];
  }
  NSString *directory = [root stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
  [manager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:@{NSFileProtectionKey:NSFileProtectionComplete} error:nil];
  NSString *name = filename.lastPathComponent.length ? filename.lastPathComponent : @"attachment.bin";
  NSURL *url = [NSURL fileURLWithPath:[directory stringByAppendingPathComponent:name]];
  NSError *error;
  if (![data writeToURL:url options:NSDataWritingAtomic | NSDataWritingFileProtectionComplete error:&error]) { reject(@"ATTACHMENT_WRITE", @"附件暂存失败", error); return; }
  dispatch_async(dispatch_get_main_queue(), ^{
    UIWindowScene *scene = nil;
    for (UIScene *candidate in UIApplication.sharedApplication.connectedScenes) if (candidate.activationState == UISceneActivationStateForegroundActive && [candidate isKindOfClass:UIWindowScene.class]) { scene = (UIWindowScene *)candidate; break; }
    UIViewController *presenter = scene.windows.firstObject.rootViewController;
    while (presenter.presentedViewController) presenter = presenter.presentedViewController;
    if (!presenter) { reject(@"ATTACHMENT_VIEW", @"请回到应用后重试", nil); return; }
    if (!share && [QLPreviewController canPreviewItem:url]) {
      LinkToAttachmentPreview *preview = [LinkToAttachmentPreview new]; preview.attachmentURL = url; preview.dataSource = preview;
      [presenter presentViewController:preview animated:YES completion:^{ resolve(@YES); }];
    } else {
      UIActivityViewController *sheet = [[UIActivityViewController alloc] initWithActivityItems:@[url] applicationActivities:nil];
      sheet.popoverPresentationController.sourceView = presenter.view;
      sheet.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(presenter.view.bounds), CGRectGetMidY(presenter.view.bounds), 1, 1);
      [presenter presentViewController:sheet animated:YES completion:^{ resolve(@YES); }];
    }
  });
}

RCT_EXPORT_METHOD(takeReminder:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  NSString *identifier = [[NSUserDefaults standardUserDefaults] stringForKey:@"linkto.pendingWorkItem"];
  [[NSUserDefaults standardUserDefaults] removeObjectForKey:@"linkto.pendingWorkItem"];
  resolve(identifier ?: (id)[NSNull null]);
}

RCT_EXPORT_METHOD(scheduleReminder:(NSString *)identifier
                  title:(NSString *)title
                  at:(double)at
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
  [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
                       completionHandler:^(BOOL granted, NSError *error) {
    if (error || !granted) {
      reject(@"REMINDER_PERMISSION", @"请在系统设置中允许 LinkTo 通知，内容已经保存", error);
      return;
    }
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = title;
    content.body = @"你安排的待办到时间了";
    content.sound = [UNNotificationSound defaultSound];
    content.userInfo = @{ @"workItemId": identifier };
    NSTimeInterval delay = MAX(1.0, at / 1000.0 - [[NSDate date] timeIntervalSince1970]);
    UNTimeIntervalNotificationTrigger *trigger = [UNTimeIntervalNotificationTrigger triggerWithTimeInterval:delay repeats:NO];
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:[@"linkto-work-" stringByAppendingString:identifier] content:content trigger:trigger];
    [center addNotificationRequest:request withCompletionHandler:^(NSError *addError) {
      if (addError) reject(@"REMINDER_ERR", addError.localizedDescription, addError);
      else resolve(@YES);
    }];
  }];
}

RCT_EXPORT_METHOD(cancelReminder:(NSString *)identifier
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  [[UNUserNotificationCenter currentNotificationCenter] removePendingNotificationRequestsWithIdentifiers:@[[@"linkto-work-" stringByAppendingString:identifier]]];
  resolve(@YES);
}

RCT_EXPORT_METHOD(cancelAllReminders:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
  [center removeAllPendingNotificationRequests];
  [center removeAllDeliveredNotifications];
  [[NSUserDefaults standardUserDefaults] removeObjectForKey:@"linkto.pendingWorkItem"];
  resolve(@YES);
}

RCT_EXPORT_METHOD(sha256Hex:(NSString *)msg
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  @try {
    NSData *data = [msg dataUsingEncoding:NSUTF8StringEncoding];
    uint8_t digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    resolve(hexFromBytes(digest, CC_SHA256_DIGEST_LENGTH));
  } @catch (NSException *e) {
    reject(@"SHA256_ERR", e.reason, nil);
  }
}

RCT_EXPORT_METHOD(randomB64:(NSInteger)len
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  @try {
    NSInteger n = MIN(MAX(len, 16), 1024);
    uint8_t *bytes = (uint8_t *)malloc((size_t)n);
    if (!bytes) { reject(@"RANDOM_ERR", @"alloc failed", nil); return; }
    int rc = SecRandomCopyBytes(kSecRandomDefault, (size_t)n, bytes);
    if (rc != errSecSuccess) {
      free(bytes);
      reject(@"RANDOM_ERR", [NSString stringWithFormat:@"SecRandomCopyBytes rc=%d", rc], nil);
      return;
    }
    NSData *data = [NSData dataWithBytes:bytes length:(NSUInteger)n];
    free(bytes);
    resolve([data base64EncodedStringWithOptions:0]);
  } @catch (NSException *e) {
    reject(@"RANDOM_ERR", e.reason, nil);
  }
}

RCT_EXPORT_METHOD(pbkdf2Hex:(NSString *)password
                  salt:(NSString *)salt
                  iterations:(NSInteger)iterations
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  @try {
    NSInteger iters = MIN(MAX(iterations, 10000), 1000000);
    NSData *pw = [password dataUsingEncoding:NSUTF8StringEncoding];
    NSData *sl = [salt dataUsingEncoding:NSUTF8StringEncoding];
    uint8_t key[32];
    int rc = CCKeyDerivationPBKDF(kCCPBKDF2, (const char *)pw.bytes, pw.length,
                                  (const uint8_t *)sl.bytes, sl.length,
                                  kCCPRFHmacAlgSHA256, (unsigned)iters, key, sizeof(key));
    if (rc != kCCSuccess) {
      reject(@"PBKDF2_ERR", [NSString stringWithFormat:@"CCKeyDerivationPBKDF rc=%d", rc], nil);
      return;
    }
    resolve(hexFromBytes(key, sizeof(key)));
  } @catch (NSException *e) {
    reject(@"PBKDF2_ERR", e.reason, nil);
  }
}

RCT_EXPORT_METHOD(inspectTlsPeer:(NSString *)host
                  port:(NSInteger)port
                  trustedCaPems:(NSArray<NSString *> *)trustedCaPems
                  startTls:(NSString *)startTls
                  timeoutMs:(NSInteger)timeoutMs
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  if (!host.length || port <= 0 || port > 65535) {
    reject(@"TLS_PROBE_ARGS", @"无效的主机或端口", nil);
    return;
  }
  if ([startTls isEqualToString:@"smtp"]) {
    resolve(@{
      @"systemTrusted": @NO,
      @"trustedByCustomCa": @NO,
      @"chain": @[],
      @"error": @"iOS 暂仅支持隐式 TLS（993 / 465）证书检测"
    });
    return;
  }

  dispatch_queue_t q = dispatch_queue_create("com.linkto.tls-probe", DISPATCH_QUEUE_SERIAL);
  NSArray<NSString *> *caPemsCopy = trustedCaPems ? [trustedCaPems copy] : @[];
  NSString *hostCopy = [host copy];
  NSInteger clampedTimeout = MIN(MAX(timeoutMs, 2000), 15000);

  __block BOOL finished = NO;
  __block nw_connection_t conn = nil;
  void (^finish)(NSDictionary *) = ^(NSDictionary *result) {
    if (finished) return;
    finished = YES;
    if (conn) {
      nw_connection_cancel(conn);
      conn = nil;
    }
    resolve(result);
  };

  nw_parameters_configure_protocol_block_t configureTls = ^(nw_protocol_options_t tlsOptions) {
    sec_protocol_options_t secOpts = nw_tls_copy_sec_protocol_options(tlsOptions);
    sec_protocol_options_set_tls_server_name(secOpts, hostCopy.UTF8String);
    sec_protocol_options_set_verify_block(secOpts, ^(sec_protocol_metadata_t metadata, sec_trust_t trustRef, sec_protocol_verify_complete_t complete) {
      (void)metadata;
      SecTrustRef trust = sec_trust_copy_ref(trustRef);
      NSMutableArray *chainList = [NSMutableArray array];
      NSString *leafPem = nil;
      NSString *leafSha256 = nil;
      BOOL systemTrusted = NO;
      BOOL trustedByCustomCa = NO;
      NSString *matchedCaSha256 = nil;
      NSString *matchedCaPem = nil;

      if (trust) {
        CFArrayRef certChain = SecTrustCopyCertificateChain(trust);
        if (certChain) {
          CFIndex count = CFArrayGetCount(certChain);
          for (CFIndex i = 0; i < count; i++) {
            SecCertificateRef cert = (SecCertificateRef)CFArrayGetValueAtIndex(certChain, i);
            NSDictionary *info = secCertToDict(cert, count > 1 && i > 0);
            if (info) {
              [chainList addObject:info];
              if (i == 0) {
                leafPem = info[@"pem"];
                leafSha256 = info[@"sha256"];
              }
            }
          }
          CFRelease(certChain);
        }

        SecPolicyRef sslPolicy = SecPolicyCreateSSL(true, (__bridge CFStringRef)hostCopy);
        if (sslPolicy) {
          SecTrustSetPolicies(trust, sslPolicy);
          CFRelease(sslPolicy);
        }

        SecTrustSetAnchorCertificates(trust, NULL);
        SecTrustSetAnchorCertificatesOnly(trust, false);
        CFErrorRef sysErr = NULL;
        systemTrusted = SecTrustEvaluateWithError(trust, &sysErr);
        if (sysErr) CFRelease(sysErr);

        if (!systemTrusted && caPemsCopy.count > 0) {
          for (NSString *caPem in caPemsCopy) {
            SecCertificateRef caCert = createSecCertFromPem(caPem);
            if (!caCert) continue;
            NSData *caDer = CFBridgingRelease(SecCertificateCopyData(caCert));
            NSString *caSha256 = caDer ? sha256HexFromData(caDer) : nil;

            SecTrustSetAnchorCertificates(trust, (__bridge CFArrayRef)@[ (__bridge id)caCert ]);
            SecTrustSetAnchorCertificatesOnly(trust, true);
            CFErrorRef caErr = NULL;
            BOOL ok = SecTrustEvaluateWithError(trust, &caErr);
            if (caErr) CFRelease(caErr);
            CFRelease(caCert);

            if (ok) {
              trustedByCustomCa = YES;
              matchedCaSha256 = caSha256;
              matchedCaPem = caPem;
              break;
            }
            if (!trustedByCustomCa && leafSha256.length && caSha256.length && [leafSha256 isEqualToString:caSha256]) {
              trustedByCustomCa = YES;
              matchedCaSha256 = caSha256;
              matchedCaPem = leafPem;
              break;
            }
          }
        }
        CFRelease(trust);
      }

      // 探针连接只校验并读取证书，永远拒绝继续建连，不发送任何业务数据
      complete(false);

      NSMutableDictionary *res = [NSMutableDictionary dictionaryWithDictionary:@{
        @"systemTrusted": @(systemTrusted),
        @"trustedByCustomCa": @(trustedByCustomCa),
        @"chain": chainList
      }];
      if (matchedCaSha256) res[@"matchedCaSha256"] = matchedCaSha256;
      if (matchedCaPem) res[@"matchedCaPem"] = matchedCaPem;
      if (leafPem) res[@"leafPem"] = leafPem;
      finish(res);
    }, q);
  };

  nw_parameters_t params = nw_parameters_create_secure_tcp(configureTls, NW_PARAMETERS_DEFAULT_CONFIGURATION);
  NSString *portStr = [NSString stringWithFormat:@"%ld", (long)port];
  nw_endpoint_t endpoint = nw_endpoint_create_host(hostCopy.UTF8String, portStr.UTF8String);
  conn = nw_connection_create(endpoint, params);
  nw_connection_set_queue(conn, q);

  nw_connection_set_state_changed_handler(conn, ^(nw_connection_state_t state, nw_error_t error) {
    if (state == nw_connection_state_failed || (state == nw_connection_state_waiting && error != NULL)) {
      NSString *errMsg = @"TLS 探测连接失败";
      if (error) {
        CFErrorRef cfErr = nw_error_copy_cf_error(error);
        if (cfErr) {
          NSError *nsErr = CFBridgingRelease(cfErr);
          if (nsErr.localizedDescription.length) errMsg = nsErr.localizedDescription;
        }
      }
      finish(@{
        @"systemTrusted": @NO,
        @"trustedByCustomCa": @NO,
        @"chain": @[],
        @"error": errMsg
      });
    }
  });

  nw_connection_start(conn);

  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(clampedTimeout * NSEC_PER_MSEC)), q, ^{
    finish(@{
      @"systemTrusted": @NO,
      @"trustedByCustomCa": @NO,
      @"chain": @[],
      @"error": @"TLS 证书探测超时"
    });
  });
}

RCT_EXPORT_METHOD(haptic:(NSString *)kind
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  dispatch_async(dispatch_get_main_queue(), ^{
    if ([kind isEqualToString:@"heavy"]) {
      UIImpactFeedbackGenerator *g = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleHeavy];
      [g impactOccurred];
    } else if ([kind isEqualToString:@"warn"]) {
      UINotificationFeedbackGenerator *g = [[UINotificationFeedbackGenerator alloc] init];
      [g notificationOccurred:UINotificationFeedbackTypeWarning];
    } else {
      UIImpactFeedbackGenerator *g = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight];
      [g impactOccurred];
    }
    resolve(@(YES));
  });
}

@end
