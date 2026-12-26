# QCLB 端到端加密聊天（qclb-chat）

> 状态：**M1 原型 + M2 部署已完成** · 线上地址：https://chat.0720xxz.com
> 详细方案见 [docs/DESIGN.md](docs/DESIGN.md) · 后续方向（APK / 无厂商推送 / 前向保密）见 [docs/ROADMAP.md](docs/ROADMAP.md)

一个自建的团队内部通讯工具：消息在客户端用 WebCrypto 加密后才上传，服务器只保存密文与路由所需的元数据。

## 里程碑

| 阶段 | 内容 | 状态 |
|---|---|---|
| M0 立项 | 仓库 + 方案 | ✅ 完成 |
| M1 原型 | 注册登录 + 公钥目录 + 1:1 收发密文 + TOFU 防换钥 + PWA 适配 + 自动化测试 | ✅ 完成 |
| M2 部署 | 分配 `chat.0720xxz.com` 域名、Let's Encrypt HTTPS（自动续期）、nginx 反代上线 | ✅ 完成 |
| M3 成品与加固 | **Android APK 封装** + **前台常驻服务自建推送（不依赖厂商推送/FCM）** + 前向保密 + 邮箱注册 | 规划中（见 [ROADMAP.md](docs/ROADMAP.md)） |
| M4 扩展 | 加密群聊 / 加密文件附件 / 已读回执 | PR #2 开发中，未部署 |

- 服务端：[server.js](server.js)，Node ≥ 18 单文件，**不用任何第三方依赖**，数据以 JSON 落盘
- 客户端：纯静态页面 [public/](public)，使用原生 WebCrypto（ECDH P-256 / HKDF-SHA256 / AES-256-GCM）
- 加密核心：[public/qcrypto.js](public/qcrypto.js)，浏览器和测试代码用的是同一份

## 快速开始

```bash
QCLB_INVITE=demo node server.js     # Windows PowerShell 下：$env:QCLB_INVITE='demo'; node server.js
# 浏览器打开 http://127.0.0.1:8787 （WebCrypto 只能在 HTTPS 或 localhost 下使用）

npm test                            # 端到端测试：注册/登录/目录/收发/篡改/越权/库内无明文
```

## 协议 qclb/v1

| 用途 | 算法 |
|---|---|
| 身份密钥 | ECDH P-256，在浏览器中生成，私钥不离开本机 |
| 私钥本地封装 | PBKDF2-SHA256(口令, 随机盐, 310000 轮) → AES-256-GCM，结果存 localStorage，也可导出成备份文件 |
| 登录认证 | `auth = PBKDF2-SHA256(口令, "qclb/v1/auth\|用户名")`，服务器只拿到 auth，再对它做 scrypt 后入库 |
| 消息密钥 | `HKDF-SHA256(ECDH(我的私钥, 对方公钥), salt=每条随机16B, info="qclb/v1/msg\|from\|to")` |
| 消息加密 | AES-256-GCM，IV 随机 12 字节，AAD = info，明文为 `{t, ts}` |
| 公钥指纹 | SHA-256(未压缩公钥点) 的前 16 字节，用于线下核对 |

- 封装私钥的密钥和登录 auth 用的盐不同，所以服务器拿到 auth 也推不出封装密钥。
- 双方用的是静态 ECDH 密钥对，共享密钥对称，发送方也能解密自己发出的消息，用来显示历史。
- **TOFU**：客户端第一次见到某个联系人的公钥时记下其指纹。之后指纹若发生变化，会弹出红色警告并禁止发送，直到用户确认已线下核对。

## 本机离线缓存与密钥恢复

- 默认关闭。在聊天侧栏点「开启缓存」后，本浏览器按账号保存最近一次同步的单聊文字快照。限近 7 天、最多 100 条、约 192 KiB 的序列化内容，不保存群消息、引用或附件。快照按消息时间筛选，在同步或单聊更新时重写，浏览器关闭时不会定时擦除旧密文。
- 首次联网完成 Service Worker 安装后，断网时可在登录页填写账号和口令，点「离线查看本机缓存」。只读模式不登录服务器、不发送回执。离线内容可能落后于服务器。退出账号后仍保留密文，共用设备请勿开启。侧栏或离线查看窗口都可清除并停用缓存。
- 本地快照使用身份密钥、独立的 HKDF 上下文和随机盐，通过 AES-GCM 加密。缓存写入是异步的，快速关闭、清除网站数据或更换密钥可能导致缓存不可用。缓存不能代替密钥备份。
- 换设备前导出密钥，确认下载文件存在。在新设备导入 JSON，核对账号与指纹，再输入原口令登录。恢复会验证公私钥是否匹配，覆盖另一把本机密钥或替换服务端公钥需确认。导入错误可点「取消导入」。备份不包含聊天记录或缓存。

## 二维码核验身份

双方进入彼此的单聊，点击「核验」。当面互拍对方屏幕，或通过已核实身份的独立渠道交换二维码图片。桌面可选择图片，手机拍照功能取决于系统文件选择器。支持 12 MiB 以内的 PNG、JPEG 和 WebP。不支持拍照或识别失败时可逐组比对公开指纹。

二维码按展示者、接收者的顺序包含双方账号与公开指纹。请勿公开分享。图片只在浏览器本地识别。自己的码、其他会话的码或任一指纹不一致均无法通过。换钥后即使匹配，也需明确确认才能信任新密钥。静态二维码无法证明对方此刻在线。

前端随包提供 qrcode-generator 2.0.4（[MIT](public/vendor/qrcode-license.txt)）和 jsQR 1.4.0（[Apache-2.0](public/vendor/jsqr-license.txt)），取自 npm 发行包的 dist/qrcode.mjs 与 dist/jsQR.js，已去掉行尾空白。无需外部二维码服务。

## 群聊和附件

群主可维护 2–24 人群。群名和每条消息各使用随机 AES-GCM 密钥，分别向成员封装。成员换钥后先在单聊中核对指纹，群资料无法验证时由群主重新保存。已读人数只计算收到过该消息、仍在同一次成员关系中且已读位置覆盖该消息的其他成员。

图片和文件上限 8 MiB。文件名、类型、解密密钥与引用保存在加密正文内。服务器可见成员、时间、已读位置及密文大小。草稿和待发送任务仅保存在内存中，离线时等待联网，在线遇到超时、网络错误或 HTTP 408、500、502、503、504 时按 1、2、4 秒间隔重试，仍失败可手动重试，刷新或退出前请确认发送结果。

运行 `npm test` 验证 API、旧库迁移及过期清理。安装 Python Playwright 和 Chromium 后运行 `python3 test/browser.py` 验证三客户端、移动视口及 Service Worker。

## API

详见 [同步、群和附件协议](docs/CHAT-API.md) 与 [升级和回滚](docs/CHAT-UPGRADE.md)。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | /api/config | 是否需要邀请码、离线消息保留天数 |
| POST | /api/register | `{username, auth, pubKey, invite}` |
| POST | /api/login | `{username, auth}` → `{token, user}` |
| POST | /api/logout | 注销当前会话 |
| GET | /api/me | 当前用户 |
| GET | /api/users | 公钥目录 |
| PUT | /api/keys | `{auth, pubKey}`，替换自己的公钥，需要再次验证口令 |
| POST | /api/messages | `{to, salt, iv, ct}`，上传密文 |
| GET | /api/messages?since=ID&wait=秒 | 拉取密文，长轮询，最长挂起 30 秒 |

除 health / config / register / login 外，其余接口都要带 `Authorization: Bearer <token>`。数据库只保存 token 的 SHA-256。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| HOST / PORT | 127.0.0.1 / 8787 | 监听地址与端口 |
| QCLB_INVITE | 空 | 设置后，注册需要填写这个邀请码 |
| QCLB_TRUST_PROXY | 0 | 部署在 nginx 后面时设为 1，限流按 X-Real-IP 统计 |
| QCLB_RETENTION_DAYS | 30 | 密文保留天数，0 表示永久保留 |
| QCLB_SESSION_DAYS | 7 | 登录会话有效期（天） |
| QCLB_DATA_DIR | ./data | 含 db.json 和 attachments/ 的数据目录 |

## 部署到 154.37.222.5（chat.0720xxz.com）

1. 在 DNS 中添加 A 记录：`chat.0720xxz.com → 154.37.222.5`
2. 把项目上传到 `/opt/qclb-chat`，然后创建 `qclb` 用户并执行 chown（具体命令见 [deploy/qclb-chat.service](deploy/qclb-chat.service) 文件头部注释）
3. 修改 service 文件中的 `QCLB_INVITE`，执行 `systemctl enable --now qclb-chat`
4. 申请证书：`certbot certonly --nginx -d chat.0720xxz.com`；把 [deploy/nginx-qclb.conf](deploy/nginx-qclb.conf) 放进 `/etc/nginx/conf.d/`；执行 `nginx -t && systemctl reload nginx`
5. 访问 https://chat.0720xxz.com 验证
6. 停写并备份完整数据目录，包含附件、账号及认证数据。限制访问并验证恢复，详见升级说明。

## 安卓使用说明（主要使用场景）

M1 以 **PWA** 的形式面向安卓：不用发 APK，用浏览器打开就能用，也可以“安装”到桌面，像 App 一样全屏运行。

| 能力 | 状态 |
|---|---|
| 手机布局 | 竖屏单栏：先显示联系人列表，点进去是全屏会话；系统返回键回到列表；适配软键盘弹出和刘海屏安全区 |
| 添加到主屏幕 | 用 Chrome 或 Edge 打开 https://chat.0720xxz.com ，点页面里的“安装”横幅，或在浏览器菜单里选“添加到主屏幕”（**必须是 HTTPS**） |
| 新消息通知 | 开启后，App 切到后台的**几分钟内**仍会弹系统通知。通知只显示“某某发来一条加密消息”，**锁屏上不显示明文** |
| 断网打开 | Service Worker 缓存了页面外壳，没网也能打开界面；`/api` 接口一律不缓存 |
| 密钥防丢 | 注册后会一直显示“尚未备份”横幅，直到导出过一次备份；同时向浏览器申请持久化存储 |

**安卓上的已知限制（v0.1）**
- **App 被系统杀掉后收不到通知**。安卓会冻结后台网页；Web Push 依赖 FCM，在国内不可用，很多国产机也没有 GMS。要可靠的后台推送，需要原生外壳，见下面的 M2 选项。
- **私钥可能被清掉**：清除浏览器数据、手机管家“清理”、卸载 PWA，都会删掉私钥。**务必导出备份**，并把备份文件另存到电脑或网盘。
- 推荐使用 Chrome、Edge，或基于 Chromium 的厂商浏览器（华为、小米、vivo 等）。**不建议在微信内置浏览器里使用**：那里的存储随时可能被清掉，也不能安装到桌面。
- 低端机上，登录和注册时的密钥运算大约需要 1～3 秒，页面会显示“正在进行密钥运算…”。

**M2 可选：原生安卓外壳**。用 WebView 或 Capacitor 把同一套前端打包成 APK，再加一个常驻的前台服务保持长连接，或者接入厂商推送通道，就能实现 App 被杀后仍收到通知。另外，前端代码打包进 APK 之后，就不再依赖服务器每次下发 JS，顺带缓解“服务器被篡改”的风险。

## 安全模型与已知缺口（v0.1）

| 项目 | 说明 |
|---|---|
| 服务器能看到 | 谁给谁发了消息、发送时间、密文长度、公钥目录 |
| 服务器看不到 | 消息内容、用户私钥、原始口令 |
| 私钥 | 只存在浏览器中，经口令封装后存 localStorage；解开后是**不可导出**的 CryptoKey，只保存在内存里（因此刷新页面后要重新输入口令） |
| 传输 | 全站 HTTPS + HSTS；严格 CSP，禁止内联脚本；前端只用 textContent 渲染 |

**尚未覆盖**：
- 元数据防泄露
- 前向保密（Double Ratchet）
- 多设备同步：目前只能手动导出、导入备份；换钥之后，旧消息在新密钥下无法解密
- 用户名与 @0720xxz.com 邮箱绑定（计划在 M2 实现）
- 语音消息、撤回及表情回应

> 注意：前端代码由服务器下发，因此“服务器被看光”不泄露内容的前提是服务器**只被读取、没有被篡改**。如果攻击者能修改服务器上的 JS，就可以在下一次登录时窃取口令。后续可以考虑用浏览器扩展或桌面客户端固定前端代码，或者引入子资源完整性校验。
