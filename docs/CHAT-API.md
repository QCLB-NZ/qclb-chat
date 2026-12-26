# 加密聊天 API

本页接口均要求 Authorization 请求头携带 Bearer 令牌。除附件字节外使用 JSON。密文字段使用标准 Base64，单聊和成员封装使用 16 字节 salt、12 字节 iv 及包含认证标签的 ct。客户端实现见 public/qcrypto.js。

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

## 附件

1. POST /api/files 上传二进制密文，Content-Length 为 16 至 8388624 字节。成功返回 {id}。超限返回 413。
2. 将 id 放入消息的 file 字段，文件元数据放在加密正文。仅原上传者可绑定一次。未绑定上传一小时失效，重启也会失效。收到 409 且 code 为 UPLOAD_EXPIRED 可重新加密上传一次。网络超时先按原请求重试，避免重复提交。
3. GET /api/files?message=消息编号 下载密文。无权、过期或缺失均返回 404。成员重新加入后只可拉取本次入群起的内容，已下载副本无法撤销。
4. 服务启动及每小时清理过期消息、对应附件和回执，并清理超过一小时的孤立上传。保留天数为 0 时不按消息年龄删除。
