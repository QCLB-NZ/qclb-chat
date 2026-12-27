# QCLB 端到端加密聊天 · 技术方案（M1 + M2）

> 本文保留初版的设计背景。开发分支的功能和验证范围见 [开发交接](CHAT-HANDOFF.md)，当前接口以 [协议说明](CHAT-API.md) 为准。

> 下文的 `client_max_body_size 64k` 仅适用于早期文字原型。当前部署请按[升级与回滚说明](CHAT-UPGRADE.md)使用 9m 限制并验证实际站点配置。

## 1. 目标与边界

构建一个自建的团队内部通讯工具：**消息在客户端本地完成加密，服务器仅保存密文和路由所需的最小元数据**。即便服务器与数据库文件被完整读取，也无法还原任何消息明文、用户私钥或原始口令。

- **已完成**：
  - **M1 原型**：注册 / 登录、公钥目录、1:1 密文收发、长轮询实时推送、TOFU 防换钥、密钥备份/导入、移动端 PWA 适配、37 项端到端自动化测试。
  - **M2 部署上线**：分配 `chat.0720xxz.com` 子域、Let's Encrypt HTTPS（DNS-01 自动续期）、nginx 反向代理与后台常驻服务。

---

## 2. 密码学协议 `qclb/v1`

所有加密运算均基于标准 WebCrypto API（[public/qcrypto.js](../public/qcrypto.js)），浏览器与 Node 端测试共用同一份实现。

| 用途 | 算法 | 说明 |
|---|---|---|
| 身份密钥 | ECDH P-256 | 客户端本地生成，私钥永不离开本机 |
| 私钥本地封装 | PBKDF2-SHA256（口令 + 随机 16B 盐，310,000 轮）→ AES-256-GCM | 封装后存入 `localStorage`，也可导出为 JSON 备份文件 |
| 登录认证值 | `auth = PBKDF2-SHA256(口令, "qclb/v1/auth\|" + 用户名, 310,000 轮)` | 服务器只收到 `auth`，拿不到原始口令；服务端再对 `auth` 做 `scrypt` 后落盘 |
| 会话基础密钥 | `shared = ECDH(我的私钥, 对方公钥)` | 静态-静态 ECDH，双方推导出同一共享密钥，发送方也可解密自己发出的历史消息 |
| 单条消息密钥 | `HKDF-SHA256(shared, salt=每条随机 16B, info="qclb/v1/msg\|from\|to")` | 每条消息使用独立 AES-256-GCM 密钥 |
| 消息加密 | AES-256-GCM（随机 12B IV，AAD = `info`） | 明文为 `JSON.stringify({ t, ts })`；AAD 绑定收发双方，防止密文被改投到其他会话 |
| 公钥指纹 | `SHA-256(未压缩公钥点 65B)` 取前 16B | 4 位一组大写十六进制，用于线下当面/电话核对 |

### 关键安全设计
1. **口令与认证隔离**：封装私钥使用随机盐，登录 `auth` 使用固定上下文盐，两者相互独立；服务器即便拿到 `auth` 也无法推导出私钥封装密钥。
2. **内存级不可导出私钥**：登录解封后，私钥以 `extractable = false` 导入内存，刷新页面需重新输入口令解锁。
3. **TOFU（Trust On First Use）防换钥**：首次见到联系人公钥时记录指纹；后续目录中的公钥若发生变化，会话页展示红色警告并**禁止发送**，直至线下核对并手动信任新指纹。
4. **服务端防篡改与防泄露**：
   - 会话表仅存 `SHA-256(token)`，数据库泄露后无法直接冒用 token；
   - 公钥入库前验证曲线点合法性，并拒绝任何包含 `d` 字段（私钥）的 JWK；
   - 严格 CSP 禁止内联脚本，前端统一使用 `textContent` 渲染，防 XSS；
   - 写盘采用写临时文件 + 原子重命名。

---

## 3. 服务端 API 与存储

单文件零依赖 Node.js 服务（[server.js](../server.js)），数据落盘至 `data/db.json`：

- `GET /api/health`：健康检查
- `GET /api/config`：返回是否需要邀请码、离线密文保留天数
- `POST /api/register`：`{ username, auth, pubKey, invite }`
- `POST /api/login`：`{ username, auth }` → `{ token, user }`（有效期 7 天）
- `POST /api/logout`：注销当前会话
- `GET /api/me`：当前用户信息
- `GET /api/users`：公钥目录
- `PUT /api/keys`：`{ auth, pubKey }`，换设备/丢钥时替换公钥（需二次校验 `auth`）
- `POST /api/messages`：`{ to, salt, iv, ct }`，上传密文
- `GET /api/messages?since=<id>&wait=<0..30>`：长轮询拉取密文，新消息到达时立即唤醒返回

---

## 4. 生产部署架构（M2）

- **域名**：`https://chat.0720xxz.com`（Cloudflare DNS A 记录指向 `154.37.222.5`，DNS-only 直连，利于长连接）
- **HTTPS**：`lego` 通过 Cloudflare DNS-01 签发 Let's Encrypt 证书，并配置每周自动续期任务 `QclbChatCertRenew`
- **反向代理**：服务器 nginx（`C:\BtSoft\nginx\conf\vhost\chat.0720xxz.com.conf`），开启 HTTP→HTTPS 301、HSTS、`proxy_buffering off`、`proxy_read_timeout 60s`、`client_max_body_size 64k`
- **应用进程**：Node.js 监听 `127.0.0.1:8787`，通过 Windows 计划任务 `QclbChat` 以 `SYSTEM` 身份开机自启并失败自动重启，开启邀请码注册

---

## 5. 当前安全模型与已知缺口（v0.1）

| 维度 | 说明 |
|---|---|
| 服务器可见 | 谁给谁发了消息、发送时间、密文长度、公钥目录 |
| 服务器不可见 | 消息内容、用户私钥、原始口令 |
| 已知缺口 | 元数据防泄露、前向保密（Double Ratchet）、多设备同步、Web 端代码由服务器下发（若服务器被篡改 JS 可能窃取口令 — 将在 M3 APK 形态下彻底缓解） |
