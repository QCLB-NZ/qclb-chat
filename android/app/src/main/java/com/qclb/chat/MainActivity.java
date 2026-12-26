package com.qclb.chat;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.CookieManager;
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

public final class MainActivity extends Activity {
    private static final int PICK_FILE = 501;
    private ValueCallback<Uri[]> picker;
    private DocumentSaver saver;
    private WebView web;
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self'; "
            + "img-src 'self' data: blob:; media-src blob:; connect-src 'self'; worker-src 'none'; "
            + "manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

    @Override
    @SuppressLint("SetJavaScriptEnabled") // Only bundled modules run in the main frame.
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        saver = new DocumentSaver(this, web);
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
                saver.disconnect();
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (ShellPolicy.HOME.equals(url)) saver.connect();
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true; // Never navigate the application window to a remote document.
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String file = ShellPolicy.route(request.getUrl().toString(), request.getMethod(), request.isForMainFrame());
                if (ShellPolicy.API.equals(file)) return null;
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
    @Override protected void onPause() { web.onPause(); super.onPause(); }
    @Override protected void onResume() { super.onResume(); web.onResume(); }
    @Override protected void onDestroy() {
        finishPicker(null);
        saver.disconnect();
        web.stopLoading();
        web.destroy();
        web = null;
        super.onDestroy();
    }
}
