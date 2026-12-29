package com.qclb.chat;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity {
    private static final int PICK_FILE = 501;
    private static final int RECORD_AUDIO = 503;
    private PermissionRequest audio;
    private boolean requestingAudio;
    private boolean foreground;
    private ValueCallback<Uri[]> picker;
    private DocumentSaver saver;
    private AlertBridge alerts;
    private WebView web;
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self'; "
            + "img-src 'self' data: blob:; media-src blob:; connect-src 'self'; worker-src 'none'; "
            + "manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

    @Override
    @SuppressLint("SetJavaScriptEnabled") // Only bundled modules run in the main frame.
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        web = new WebView(this);
        saver = new DocumentSaver(this, web);
        alerts = new AlertBridge(this, web);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setUserAgentString(settings.getUserAgentString() + " QCLBAndroid/1");
        CookieManager.getInstance().setAcceptCookie(false);
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) {
                if (!foreground || requestingAudio || audio != null || !allowedAudio(request)) {
                    request.deny();
                    return;
                }
                audio = request;
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    finishAudio(true);
                    return;
                }
                requestingAudio = true;
                try {
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, RECORD_AUDIO);
                } catch (SecurityException unavailable) {
                    requestingAudio = false;
                    finishAudio(false);
                }
            }

            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                // Never give a late Android result to a different WebView request.
                if (audio == request) audio = null;
            }

            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                       FileChooserParams params) {
                if (picker != null || !ShellPolicy.HOME.equals(view.getUrl())
                        || params.getMode() != FileChooserParams.MODE_OPEN) {
                    callback.onReceiveValue(null);
                    return true;
                }
                picker = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(PickerPolicy.mime(params.getAcceptTypes()))
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    startActivityForResult(intent, PICK_FILE);
                } catch (ActivityNotFoundException | SecurityException unavailable) {
                    finishPicker(null);
                }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                finishAudio(false);
                saver.disconnect();
                alerts.disconnect();
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (ShellPolicy.HOME.equals(url)) {
                    saver.connect();
                    alerts.connect();
                }
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true; // Never navigate the application window to a remote document.
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String file = ShellPolicy.route(request.getUrl().toString(), request.getMethod(), request.isForMainFrame());
                if (ShellPolicy.API.equals(file)) return apiResponse(request);
                if (ShellPolicy.BLOCK.equals(file)) return unavailable();
                try {
                    InputStream bytes = getAssets().open(file);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Content-Security-Policy", CSP);
                    headers.put("Cache-Control", "no-store");
                    headers.put("X-Content-Type-Options", "nosniff");
                    headers.put("Referrer-Policy", "no-referrer");
                    String encoding = file.endsWith(".png") ? null : "UTF-8";
                    return new WebResourceResponse(ShellPolicy.mime(file), encoding, 200, "OK", headers, bytes);
                } catch (IOException missing) {
                    return unavailable();
                }
            }
        });
        if (Build.VERSION.SDK_INT >= 30) {
            web.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets edges = insets.getInsets(WindowInsets.Type.systemBars() |
                        WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::back);
        }
        setContentView(web);
        web.loadUrl(ShellPolicy.HOME);
    }

    private boolean allowedAudio(PermissionRequest request) {
        return web != null && request.getOrigin() != null && ShellPolicy.audioOnly(
                web.getUrl(), request.getOrigin().toString(), request.getResources());
    }

    private void finishAudio(boolean granted) {
        PermissionRequest pending = audio;
        if (pending == null) return;
        audio = null;
        if (granted && foreground && allowedAudio(pending)
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            pending.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pending.deny();
        }
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == AlertBridge.NOTIFICATIONS) {
            alerts.permissionResult();
            return;
        }
        if (request != RECORD_AUDIO || !requestingAudio) return;
        requestingAudio = false;
        boolean allowed = permissions.length == 1 && Manifest.permission.RECORD_AUDIO.equals(permissions[0])
                && results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED;
        // A system prompt can pause the activity. Resume only the original pending request.
        if (!allowed || foreground) finishAudio(allowed);
    }

    private void finishPicker(Uri uri) {
        ValueCallback<Uri[]> pending = picker;
        picker = null;
        if (pending != null) pending.onReceiveValue(uri == null ? null : new Uri[]{uri});
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == DocumentSaver.CREATE_DOCUMENT) {
            saver.selected(result, data);
            return;
        }
        if (request != PICK_FILE || picker == null) return;
        Uri uri = result == RESULT_OK && data != null && data.getClipData() == null ? data.getData() : null;
        boolean accepted = false;
        if (uri != null && web != null) {
            try {
                accepted = PickerPolicy.accepts(web.getUrl(), uri.toString(),
                        DocumentsContract.isDocumentUri(this, uri));
            } catch (RuntimeException invalidProvider) {
                // Treat malformed or inaccessible provider results as cancellation.
            }
        }
        finishPicker(accepted ? uri : null);
    }

    DocumentWriter.Target documentTarget(Uri uri) {
        if (!DocumentsContract.isDocumentUri(this, uri)) return null;
        return () -> getContentResolver().openOutputStream(uri, "wt");
    }

    AlertFeed alertFeed(String ticket) { return new AlertFeed(ticket); }
    // Returning null delegates API fetches to WebView. Instrumentation supplies an offline fixture.
    WebResourceResponse apiResponse(WebResourceRequest request) { return null; }

    private static WebResourceResponse unavailable() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Unavailable",
                new HashMap<>(), new ByteArrayInputStream(new byte[0]));
    }

    private void back() {
        web.evaluateJavascript("(() => { const d = document.querySelector('dialog[open]');"
                + "if (!d) return false; if (d.dispatchEvent(new Event('cancel', {cancelable:true}))) d.close();"
                + "return true; })()", closed -> {
            if (web == null || "true".equals(closed)) return;
            if (web.canGoBack()) web.goBack();
            else moveTaskToBack(true);
        });
    }

    @Override public void onBackPressed() { back(); }
    @Override protected void onPause() {
        foreground = false;
        alerts.pause();
        web.onPause();
        super.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        web.onResume();
        alerts.resume();
        if (!requestingAudio) finishAudio(true);
    }
    @Override protected void onStop() {
        finishAudio(false);
        web.evaluateJavascript("window.dispatchEvent(new Event('qclb-background'))", null);
        AlertService.visible(this, false);
        super.onStop();
    }
    @Override protected void onDestroy() {
        finishAudio(false);
        finishPicker(null);
        saver.disconnect();
        alerts.disconnect();
        web.stopLoading();
        web.destroy();
        web = null;
        super.onDestroy();
    }
}
