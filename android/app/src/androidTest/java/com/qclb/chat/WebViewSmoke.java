package com.qclb.chat;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.Notification;
import android.app.NotificationManager;
import android.service.notification.StatusBarNotification;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import org.json.JSONException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Scanner;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

/** Exercise the real packaged modules and native callbacks without credentials or a live server. */
public final class WebViewSmoke extends Instrumentation {
    private OfflineActivity screen;
    private WebView view;

    public static final class OfflineActivity extends MainActivity {
        final ArrayBlockingQueue<Intent> destinations = new ArrayBlockingQueue<>(4);

        final ArrayBlockingQueue<String> tags = new ArrayBlockingQueue<>(4);
        final CountDownLatch released = new CountDownLatch(1);
        volatile int polls;
        private static final Uri DESTINATION = Uri.parse("content://fixture.documents/document/large");
        volatile boolean saveFile;
        volatile int savedBytes;
        volatile boolean closed;

        @Override DocumentWriter.Target documentTarget(Uri uri) {
            if (!DESTINATION.equals(uri)) return null;
            return () -> new OutputStream() {
                @Override public void write(int b) throws IOException { throw new IOException(); }
                @Override public void write(byte[] data, int offset, int length) throws IOException {
                    if (closed || length > 48 * 1024) throw new IOException();
                    int start = savedBytes;
                    for (int i = 0; i < length; i++) {
                        if (data[offset + i] != (byte) ((start + i) % 251)) throw new IOException();
                    }
                    savedBytes += length;
                }
                @Override public void close() { closed = true; }
            };
        }

        @Override AlertFeed alertFeed(String ticket) {
            return new AlertFeed(ticket) {
                @Override List<String> poll() throws JSONException {
                    int id = ++polls;
                    try {
                        String tag = tags.take();
                        return parse("{\"events\":[{\"id\":" + id + ",\"tag\":\"" + tag + "\"}]}");
                    } catch (InterruptedException done) { return java.util.Collections.emptyList(); }
                }
                @Override void revoke() { released.countDown(); }
            };
        }

        @Override WebResourceResponse apiResponse(WebResourceRequest request) {
            String response = "/api/config".equals(request.getUrl().getPath())
                    ? "{\"chunkSize\":524288,\"uploadCheckpoints\":true}" : "{}";
            return new WebResourceResponse("application/json", "UTF-8",
                    new ByteArrayInputStream(response.getBytes(StandardCharsets.UTF_8)));
        }

        @Override public void startActivityForResult(Intent intent, int request) {
            if (request != DocumentSaver.CREATE_DOCUMENT) throw new AssertionError("Unexpected activity");
            destinations.add(intent);
            findViewById(android.R.id.content).post(() -> {
                if (saveFile) onActivityResult(request, RESULT_OK, new Intent().setData(DESTINATION));
                else onActivityResult(request, RESULT_CANCELED, null);
            });
        }
    }

    @Override public Activity newActivity(ClassLoader loader, String name, Intent intent) {
        if (!MainActivity.class.getName().equals(name)) throw new AssertionError("Unexpected launch");
        return new OfflineActivity();
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    private static void check(boolean ok, String stage) {
        if (!ok) throw new AssertionError(stage);
    }

    private String js(String expression) throws InterruptedException {
        ArrayBlockingQueue<String> result = new ArrayBlockingQueue<>(1);
        runOnMainSync(() -> view.evaluateJavascript(expression, v -> result.offer(v == null ? "" : v)));
        return result.poll(5, TimeUnit.SECONDS);
    }

    private void expect(String expression, String stage) throws InterruptedException {
        long limit = SystemClock.elapsedRealtime() + 30000;
        while (SystemClock.elapsedRealtime() < limit) {
            if ("true".equals(js(expression))) return;
            SystemClock.sleep(150);
        }
        throw new AssertionError(stage);
    }

    private static final class Audio extends PermissionRequest {
        final boolean extra;
        boolean granted;
        boolean denied;
        Audio(boolean extra) { this.extra = extra; }
        @Override public Uri getOrigin() { return Uri.parse(ShellPolicy.ORIGIN); }
        @Override public String[] getResources() {
            return extra ? new String[]{RESOURCE_AUDIO_CAPTURE, RESOURCE_VIDEO_CAPTURE}
                    : new String[]{RESOURCE_AUDIO_CAPTURE};
        }
        @Override public void grant(String[] resources) {
            granted = resources.length == 1 && RESOURCE_AUDIO_CAPTURE.equals(resources[0]);
        }
        @Override public void deny() { denied = true; }
    }

    private Notification event() {
        for (StatusBarNotification notice : screen.getSystemService(NotificationManager.class).getActiveNotifications()) {
            if ("qclb-activity".equals(notice.getNotification().getChannelId())) return notice.getNotification();
        }
        return null;
    }

    private void testAlerts() throws InterruptedException {
        js("document.getElementById('account-open').click();document.getElementById('alerts-toggle').click()");
        expect("document.getElementById('alerts-state').textContent.includes('已开启')", "notification start");
        runOnMainSync(() -> AlertService.visible(screen, false));
        screen.tags.add("BqYgTsq5a8c72-DGoLG5pIuE5nkDCOeO-UUYdI-patE");
        long limit = SystemClock.elapsedRealtime() + 6000;
        while (screen.polls < 2 && SystemClock.elapsedRealtime() < limit) SystemClock.sleep(80);
        waitForIdleSync();
        check(screen.polls >= 2 && event() == null, "mute tag");
        screen.tags.add("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        limit = SystemClock.elapsedRealtime() + 6000;
        while (event() == null && SystemClock.elapsedRealtime() < limit) SystemClock.sleep(80);
        Notification alert = event();
        check(alert != null && "有新的加密动态".contentEquals(alert.extras.getCharSequence(Notification.EXTRA_TEXT)),
                "private notification");
        runOnMainSync(() -> AlertService.visible(screen, true));
        js("document.getElementById('alerts-toggle').click()");
        check(screen.released.await(5, TimeUnit.SECONDS), "notification stop");
        js("document.getElementById('account-close').click()");
    }

    private void testLargeFile() throws InterruptedException, IOException {
        try (Scanner script = new Scanner(getContext().getAssets().open("large-file.js"), "UTF-8")) {
            js(script.useDelimiter("\\A").next());
        }
        expect("!!window.fixtureFailed || !!document.querySelector('[data-thread=bob]')", "large file poll");
        check(!"true".equals(js("!!window.fixtureFailed")), "large file setup");
        js("document.querySelector('[data-thread=bob]').click()");
        expect("!!document.querySelector('.file-transfer button')", "encrypted file received");
        screen.saveFile = true;
        js("document.querySelector('.file-transfer button').click()");
        expect("downloadFixture.requests.join(',') === '0,1'"
                + " && document.querySelector('.file-transfer button').textContent === '暂停下载'", "second file block");
        js("document.querySelector('.file-transfer button').click()");
        expect("downloadFixture.aborted && document.querySelector('.file-transfer button').textContent === '继续下载'",
                "download pause");
        js("window.dispatchEvent(new Event('online'))");
        expect("!!downloadFixture.synced && document.querySelector('#connection').textContent.includes('已连接')",
                "download reconnect sync");
        check(screen.destinations.isEmpty() && "true".equals(js("downloadFixture.requests.length === 2"
                + " && document.querySelector('.file-transfer progress').value === 524288 - 16"
                + " && document.querySelector('.file-transfer').textContent.includes('已暂停')"
                + " && document.documentElement.scrollWidth <= innerWidth")), "hold verified part on reconnect");
        js("document.querySelector('.file-transfer button').click()");
        Intent save = screen.destinations.poll(20, TimeUnit.SECONDS);
        check(save != null && Intent.ACTION_CREATE_DOCUMENT.equals(save.getAction())
                && "application/octet-stream".equals(save.getType())
                && "verified.bin".equals(save.getStringExtra(Intent.EXTRA_TITLE)), "large file chooser");
        expect("document.querySelector('.file-transfer').textContent.includes('文件已保存')", "large file save");
        check("true".equals(js("downloadFixture.requests.join(',') === [0,1,...Array.from({length:16},(_,i)=>i+1)].join(',')")),
                "resume download without repeated prefix");
        check(screen.closed && screen.savedBytes == 8 * 1024 * 1024 + 123, "large file contents");
        testUploadPause();
        js("document.getElementById('btn-back').click()");
        expect("!document.getElementById('chat-view').classList.contains('in-conv')", "back to inbox");
    }

    private void testUploadPause() throws InterruptedException, IOException {
        try (Scanner script = new Scanner(getContext().getAssets().open("pause-upload.js"), "UTF-8")) {
            js(script.useDelimiter("\\A").next());
        }
        expect("!!window.fixtureFailed || window.pauseFixture?.puts === 2", "second upload block");
        check("true".equals(js("!window.fixtureFailed && document.querySelector('#queue button').textContent === '暂停'")),
                "upload pause control");
        js("document.querySelector('#queue button').click()");
        expect("!!pauseFixture.aborted && document.querySelector('.paused-upload button')?.disabled === false",
                "upload abort");
        js("window.dispatchEvent(new Event('online'))");
        expect("!!pauseFixture.synced && document.querySelector('#connection').textContent.includes('已连接')",
                "upload reconnect");
        check("true".equals(js("pauseFixture.starts === 1 && pauseFixture.puts === 2 && !pauseFixture.sends"
                + " && document.querySelector('.paused-upload button')?.textContent === '继续'"
                + " && document.documentElement.scrollWidth <= innerWidth")), "paused on reconnect");
        js("document.querySelector('.paused-upload button').click()");
        expect("!!window.fixtureFailed || (pauseFixture.verified && !document.querySelector('#queue .pending'))",
                "resume from confirmed offset");
        check("true".equals(js("!window.fixtureFailed && pauseFixture.verified && pauseFixture.sends === 1")),
                "uploaded file contents");
    }

    private void testUploadRecovery() throws InterruptedException, IOException {
        String fixture;
        try (Scanner script = new Scanner(getContext().getAssets().open("resume-upload.js"), "UTF-8")) {
            fixture = script.useDelimiter("\\A").next();
        }
        js("window.uploadPhase = 'save';" + fixture);
        expect("!!window.uploadFixture", "save pending upload");
        check("true".equals(js("window.uploadFixture === 'saved'")), "upload checkpoint");
        runOnMainSync(() -> view.reload());
        expect("document.readyState === 'complete' && !window.uploadPhase"
                + " && !!document.querySelector('#verify-photo')?.hidden", "reload local shell");
        js("window.uploadPhase = 'restore';" + fixture);
        expect("!!window.uploadFixture", "restore pending upload");
        check("true".equals(js("window.uploadFixture === 'restored'")), "resumed upload contents");
    }

    private void exercise() throws InterruptedException, IOException {
        Intent intent = new Intent(getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        screen = (OfflineActivity) startActivitySync(intent);
        runOnMainSync(() -> view = (WebView) ((ViewGroup) screen.findViewById(android.R.id.content)).getChildAt(0));
        expect("document.readyState === 'complete' && !!document.querySelector('#verify-photo')?.hidden"
                + " && navigator.userAgent.includes('QCLBAndroid/') && !!crypto.subtle", "bundled startup");
        expect("document.querySelector('#emoji-panel[hidden] button') !== null"
                + " && document.documentElement.scrollWidth <= innerWidth", "bundled UI and phone layout");
        js("document.querySelector('#show-pass').click()");
        expect("document.querySelector('#f-password').type === 'text'", "show passphrase");
        expect("(() => { document.querySelector('#tab-register').click();"
                + "return document.querySelector('#f-password').type === 'password'"
                + " && !document.querySelector('#f-password2').closest('.reg-only').classList.contains('hidden');"
                + "})()", "registration view");
        // The only account in this test exists in this WebView, until the emulator is discarded.
        js("(() => { localStorage.clear(); let pubKey;"
                + "localStorage['qclb.preferences.v1.androidtest'] = JSON.stringify([{name:'bob', muted:true}]);"
                + "window.fetch = async (path, init) => {"
                + "if (path === '/api/alerts') return new Response(JSON.stringify({ticket:'a1.'+'n'.repeat(43),"
                + "tagKey:'KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio='}));"
                + "if (path === '/api/register') pubKey = window.fixturePublicKey = JSON.parse(init.body).pubKey;"
                + "if (path.startsWith('/api/messages')) return new Promise(() => {});"
                + "return new Response(JSON.stringify({user:{pubKey},token:'local-fixture'})); };"
                + "document.getElementById('f-username').value = 'androidtest';"
                + "for (const id of ['f-password','f-password2']) document.getElementById(id).value = 'emulator-only';"
                + "document.getElementById('auth-submit').click(); return true; })()");
        expect("document.querySelector('#me-name').textContent === 'androidtest'", "local WebCrypto login");
        expect("document.querySelector('#account-open').getBoundingClientRect().width > 0"
                + " && document.documentElement.scrollWidth <= innerWidth", "phone inbox");
        // Opening the system save dialog twice verifies that cancellation releases the port.
        for (int i = 0; i < 2; i++) {
            js("document.getElementById('account-open').click();document.getElementById('btn-export').click()");
            Intent save = screen.destinations.poll(8, TimeUnit.SECONDS);
            check(save != null && Intent.ACTION_CREATE_DOCUMENT.equals(save.getAction())
                    && "application/json".equals(save.getType())
                    && "qclb-key-androidtest.json".equals(save.getStringExtra(Intent.EXTRA_TITLE)), "backup chooser " + i);
            expect("!document.querySelector('#account-dialog').open", "closed account dialog");
            waitForIdleSync();
        }
        testAlerts();
        testLargeFile();
        Audio mixed = new Audio(true), single = new Audio(false);
        runOnMainSync(() -> {
            view.getWebChromeClient().onPermissionRequest(mixed);
            view.getWebChromeClient().onPermissionRequest(single);
        });
        check(mixed.denied && !mixed.granted && single.granted && !single.denied, "audio permission");
        js("document.getElementById('account-open').click();document.getElementById('btn-logout').click()");
        expect("!document.querySelector('#auth-view').classList.contains('hidden')", "logout");
        testUploadRecovery();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        int result = Activity.RESULT_CANCELED;
        try {
            exercise();
            report.putString("qclb", "OK");
            result = Activity.RESULT_OK;
        } catch (Throwable failure) {
            report.putString("qclb", failure instanceof AssertionError ? failure.getMessage() : failure.getClass().getName());
        } finally {
            if (screen != null) runOnMainSync(screen::finish);
            finish(result, report);
        }
    }
}
