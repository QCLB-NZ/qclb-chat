# 加密聊天 API

本页接口均要求 Authorization 请求头携带 Bearer 令牌。除附件字节外使用 JSON。密文字段使用标准 Base64，单聊和成员封装使用 16 字节 salt、12 字节 iv 及包含认证标签的 ct。客户端实现见 public/qcrypto.js。

## 设备与会话

- GET /api/sessions 返回当前账号未过期的 sessions，当前会话排第一。每项有 id、current、device、createdAt、expiresAt，时间以毫秒计。旧记录没有登录时间时 createdAt 为 null。id 仅用于选择会话，不能代替令牌。系统和浏览器名来自粗略识别，不用于授权。
- POST /api/sessions/revoke 传入 {id, auth} 退出一条其他会话，或传入 {others:true, auth} 退出其他所有会话。auth 为登录时使用的派生认证值，需重新输入口令。成功时返回 {revoked:数量}。口令不符返回 403，指定自己或不可见的会话返回 404。服务端完成持久化后立即以 401 结束被退出会话的未完成长轮询。
- PUT /api/keys 可带 previous（原公钥的 x.y）防止并发换钥覆盖。原公钥与服务端不一致时返回 409。变更公钥会在同一次写盘中撤销该账号除请求者之外的所有会话；提交相同公钥不会注销其他设备。
- 退出登录无法清除离线设备已保存的私钥、缓存和文件，也不会阻止知道口令的人再次登录。无法连接服务端时应在联网设备上复查会话状态。

## 一次性设备关联

旧设备在本机解锁校验后，将口令封装的身份备份和已有指纹表用一次性 AES-256-GCM 密钥再次加密。附加认证数据绑定协议版本、站点 origin、随机关联编号、账号与身份指纹。二维码包含这些字段和外层密钥，禁止把码内容放在 URL、日志或服务端请求中。新设备先通过同账号登录，再用二维码解封，检查身份与目录公钥是否一致，最后用原口令解锁。关联不调用换钥接口。

| 接口 | 请求 | 结果 |
|---|---|---|
| POST /api/links | id、publicKey（当前 x.y）、iv、ct | 返回 ttl 毫秒，最长 180000，每账号只保留一份 |
| POST /api/links/status | id | 仅签发会话可见 active 为 true |
| POST /api/links/cancel | id | 签发会话取消，重复调用安全 |
| POST /api/links/receive | id | 同账号另一个会话可领取 iv、ct，领取后立即删除，其他情况返回 404 |

中转数据只在服务进程内存中保存，单份密文的 Base64 上限 96 KiB，全局最多 128 份。退出签发会话、账号换钥、服务重启或超时都会清除关联。领取响应丢失时需重新生成，关联码不能代替口令。设备撤销不提供前向保密。

## 增量同步与回执

- GET /api/messages?since=0&revision=&wait=0 首次同步。后续 since 使用已处理的最后一条消息编号，每页最多 200 条，wait 上限 30 秒。旧客户端省略 revision 仅获取单聊。
- revision 是独立的不透明游标。原样回传，变更时响应除 messages 外还含 revision、directory、groups、reads。directory 变化后重新获取 /api/users。回执或群变动不推进消息编号。
- POST /api/read 传入 {id}，成功返回 {ok:true}。只能标记自己能访问的他人消息，位置只前进。reads 按对方用户名或群 ID 索引，再按读者索引。已读代表读到该位置，不证明逐条解密。
- 群消息只返回自己的 box。发送方还收到原始 recipients。统计时排除自己、未收件人、已退出成员、joined 版本晚于消息版本者。退出后清除对应群回执。

## 群和消息

- PUT /api/groups 提交 group（g: 加 UUID）、version（从 1 逐次递增）、按用户名升序去重的 members（含群主）、keys、iv、ct、boxes。仅创建者能修改。返回 group 和 version。joined 由服务端维护，记录各成员本次加入版本。
- keys 将用户名映射到公钥 x 和 y 用点连接的字符串。boxes 与成员顺序一致，每项含 to、salt、iv、ct。群名和群消息由客户端逐次生成内容密钥并分别封装。
- POST /api/messages 单聊传 to、salt、iv、ct、clientId、keys（双方）。群聊传 group、version、iv、ct、boxes、keys、clientId。附件可附加 file。返回 id、ts。兼容省略 clientId 和 keys 的旧版单聊。
- clientId 为发送端生成的 UUID。同一发送者在消息保留期间重试应复用原密文及编号。冲突、群版本或公钥过期返回 409，重新同步并核对成员与指纹。非成员发送返回 403。

### 成员主动退出

启用服务端在 /api/config 返回 `groupLeave:true`。非群主发送 POST /api/groups/leave，携带 group、下一版 version、keys 及面向全体剩余成员的群密文与 boxes，正文为 `{action:"leave"}`。服务端只从原成员中去掉当前登录者，清除其回执和访问权，并通知原群所有成员。群主直接退出返回 403，版本冲突返回 409。

资料的 leaves 数组按版本记录退群，每项只返回请求者自己的 box。客户端按倒序用各次退出后的成员名单和版本验证退群密文，还原群主最初加密群名时的名单。群主下次更新资料时重新封装并清空 leaves。仅剩群主时禁止发消息，仍可邀请成员。

## 加密表情回应

使用普通的 POST /api/messages 与既有单聊或群聊加密格式。加密正文含 `t`（旧客户端的文字提示）和 `reaction`，后者为 `{v:1,id,from,clientId,emoji}`。id、from、clientId 指向本会话原消息，emoji 为空字符串表示取消。服务器无需解析这些字段。

以外层发件人作为回应者，对每个原消息和回应者取消息编号最大的事件。即使取消也保留最后编号，避免延迟响应覆盖新状态。找不到原消息、原消息已撤回或标识不一致时跳过。轮询游标正常前进，已读位置、未读计数和系统通知只按普通消息计算。

## 撤回

- 在 GET /api/messages 请求同时传 `revision` 和 `recalls=1`，响应包含 `serverTime`、`recallWindowMs`（毫秒）。未声明支持的客户端不会收到撤回事件。已同步的旧客户端需升级并重新拉取。
- POST /api/messages/recall 提交原消息的 `id` 和 `clientId`，旧消息没有 clientId 时省略。仅仍有权查看消息的原作者可以操作。不存在、编号不匹配或无权限均返回 404，超过 120 秒返回 409。重复撤回同一条已撤回消息返回原事件。
- 成功时原密文、附件引用和密钥封装由一个事件替代。事件有新的递增 `id`、原消息的 `recalledId`、`from`、`ts`、`clientId`，以及 `to` 或 `group` 和 `version`。用新 id 推进轮询游标，用 recalledId 定位原消息。事件保留原消息的可见范围和过期时间。它不产生未读、通知或回执。
- 服务器持久化后停用附件下载，立即尝试清理文件，失败时交给孤立上传清理任务重试。原 clientId 在保留期内再次发送返回 409 和 `MESSAGE_RECALLED`。已离线保存的副本、已发送引用和历史备份无法保证清除。

## 附件

### 断点续传

GET /api/config 返回 `chunkSize` 表示支持分片上传，当前每片 512 KiB。先在本机一次性加密完整文件，传输时仅切分密文字节。服务器重启会清除未绑定上传状态，客户端可用同一份密文重新初始化。

1. POST /api/files/upload 传 `{clientId, size}`，size 为总密文字节数，范围 16 到 8388624。首次申请和恢复均返回 `{id,offset,size,chunkSize,busy}`。同一账号与 clientId 在一小时有效期内复用上传。新建与普通上传共享频率限制。
2. PUT /api/files/upload?id=上传编号&offset=已确认字节数 发送二进制密文。长度为剩余字节和 chunkSize 的较小值。成功返回更新后的进度。仅完整写入的分片推进 offset。连接中断或响应丢失时，重复第一步查询进度，继续使用原密文，避免混合不同的加密结果。
3. `UPLOAD_BUSY` 表示当前片正在写入，`UPLOAD_OFFSET` 表示进度已变化，`UPLOAD_EXPIRED` 表示任务不可用。以上均为 HTTP 409。只有全部上传完成且 clientId 一致才可绑定消息，否则返回 409 和 `UPLOAD_INCOMPLETE`。
4. 原账号可用 DELETE /api/files/upload?id=上传编号 放弃未绑定上传。已绑定的附件走消息访问、撤回和保留期清理流程。

### 普通上传与下载

1. POST /api/files 上传二进制密文，Content-Length 为 16 至 8388624 字节。成功返回 {id}。超限返回 413。
2. 将 id 放入消息的 file 字段，文件元数据放在加密正文。仅原上传者可绑定一次。未绑定上传一小时失效，重启也会失效。收到 409 且 code 为 UPLOAD_EXPIRED 可重新加密上传一次。网络超时先按原请求重试，避免重复提交。
3. GET /api/files?message=消息编号 下载密文。无权、过期或缺失均返回 404。成员重新加入后只可拉取本次入群起的内容，已下载副本无法撤销。
4. 服务启动及每小时清理过期消息、对应附件和回执，并清理超过一小时的孤立上传。保留天数为 0 时不按消息年龄删除。
