# QCLB Android 调试版

首版使用 Android 系统 WebView，最低 Android 8。请使用最新的 Android System WebView。应用从 APK 的 assets 加载当前仓库的 `public/`，使用固定的 `https://chat.0720xxz.com/api/`，不加载远程网页或网页的 Service Worker。只有用户主动登录后才会使用账号。后端版本决定可用功能。

## 构建与验证

用 Android Studio 打开本目录，或准备 JDK 17、Gradle 8.11.1、Android SDK 35 和 Build Tools 35.0.0 后在仓库根目录运行以下命令。

```sh
gradle -p android :app:testDebugUnitTest :app:assembleDebug :app:lintDebug
python3 android/check-assets.py android/app/build/outputs/apk/debug/app-debug.apk
```

涉及前端、Android 或构建流程的 PR 会触发 Android APK 工作流。CI 验证调试签名，逐字节核对前端资源，并将调试 APK 与 SHA-256 校验文件保存七天。调试包名为 `com.qclb.chat.debug`，每次临时构建可能使用不同签名，请使用测试账号。卸载会清除本机身份和数据。

发送图片或文件、选择二维码图片、导入或验证密钥备份时，系统会打开单文件选择器。仅使用本次选择的文档，不申请全盘存储或相机权限，不持久化文件授权。要核对二维码请先用系统相机拍摄，再点「选择图片」。选好后先检查会话与文件名，再发送。

密钥导出、已解密附件的「保存」会打开系统的另存为窗口。选择位置后，内置页面按块传输最多 8 MiB，接收完整后在后台写入并检查关闭结果。应用不写临时明文文件，不自动打开文件。取消选择不会传输内容。若系统已建好文档后发生中断，目标位置可能留下空文件或不完整内容。密钥备份已有口令保护，保存后请再做一次「验证备份」。导出的普通附件是明文，请留意云盘等目的地。

支持录音的系统 WebView 会显示语音入口。点录音后才申请麦克风权限，拒绝不会影响文字或附件。录制最长 60 秒，可试听和取消。选择使用并点发送后，才会按加密附件流程上传。录音中或等待授权时切到后台会取消本次录音。应用不申请相机或后台录音权限。

原生后台提醒仍需单独接入。请勿使用此阶段的 APK 注册需要长期保存密钥的账号。正式分发需要独立的签名与真机验证，仓库不存放签名密钥。

## Android 15 模拟器回归

Android WebView 工作流在一次性模拟器里运行独立的测试 APK。测试 Activity 拦截全部 API，在内存中模拟一次注册和登录，验证内置脚本、WebCrypto、系统保存窗口的请求与取消、音频权限范围和退出。系统另存为窗口在测试中由回调替身模拟。测试不会把账号、口令或网络地址写入测试报告。不要在有个人数据的设备上运行此测试。

测试入口位于 `src/androidTest`，不会装入交付用户的 APK。Android SDK 35 环境可用以下命令构建两份包。

```sh
gradle -p android :app:assembleDebug :app:assembleDebugAndroidTest
```

真机验收还应包含系统文档提供程序实际读写、首次授权与拒绝权限、麦克风录音质量和锁屏行为。
