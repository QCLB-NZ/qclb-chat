# QCLB Chat v0.2.0

首个公开体验版本，包含 Web、PWA、Node.js 服务端和 Android 调试版。

## 选择下载

- **安卓**　下载 `QCLB-Chat-v0.2.0-android-debug.apk`。应用固定连接 [聊天站点](https://chat.0720xxz.com)，注册需要站点邀请码。已启用端到端加密聊天、群邀请、语音、文件和可选后台提醒。
- **电脑体验**　下载 `QCLB-Chat-v0.2.0.zip` 并完整解压。安装 Node.js 22 或 24，Windows 双击 `Start-Windows.cmd`。其他系统在解压目录执行 `npm run demo`，按终端显示的地址打开。
- **网页**　访问 [chat.0720xxz.com](https://chat.0720xxz.com)。
- **文件校验**　从同一发布页下载 `SHA256SUMS`，可通过 PowerShell 的 `Get-FileHash` 或 `sha256sum -c SHA256SUMS` 比对。

## 试用和升级

本机试用只监听回环地址。注册临时账号，给 `local.demo` 发送文字即可收到加密回信。请使用测试内容。正常结束试用时临时服务器数据会清除，浏览器本机数据需自行清理。长期使用请参阅仓库的部署和备份说明。

Android 使用调试签名和单独的包名。不同构建的调试签名可能不同，升级或卸载前请导出密钥并验证备份。尚未完成正式签名和真机验收。关联设备目前共用身份密钥，现有协议不提供前向保密。
