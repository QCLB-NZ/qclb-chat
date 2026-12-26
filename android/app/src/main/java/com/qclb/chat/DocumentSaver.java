package com.qclb.chat;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One user-selected destination per save. Never expose a generic native file API. */
final class DocumentSaver {
    static final int CREATE_DOCUMENT = 502;
    private final Activity activity;
    private final WebView web;
    private WebMessagePort port;
    private boolean selecting;
    private Job job;

    private static final class Job {
        final int id;
        final int size;
        ExecutorService worker;
        DocumentWriter writer;
        boolean writing;
        volatile boolean cancelled;

        Job(int id, int size) { this.id = id; this.size = size; }
    }

    DocumentSaver(Activity activity, WebView web) {
        this.activity = activity;
        this.web = web;
    }

    void connect() {
        if (port != null || !ShellPolicy.HOME.equals(web.getUrl())) return;
        WebMessagePort[] channel = web.createWebMessageChannel();
        port = channel[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort source, WebMessage message) {
                if (source == port && ShellPolicy.HOME.equals(web.getUrl())) receive(message.getData());
            }
        });
        web.postWebMessage(new WebMessage("qclb-documents-v1", new WebMessagePort[]{channel[1]}),
                Uri.parse(ShellPolicy.ORIGIN));
    }

    void disconnect() {
        if (port != null) port.close();
        port = null;
        discard();
    }

    private void discard() {
        Job old = job;
        job = null;
        if (old == null) return;
        old.cancelled = true;
        if (old.worker != null) {
            old.worker.execute(() -> {
                try { old.writer.close(); }
                catch (IOException | RuntimeException ignored) { /* best effort after cancellation */ }
            });
            old.worker.shutdown();
        }
    }

    private void reply(int id, String op, int offset) {
        if (port == null) return;
        port.postMessage(new WebMessage("{\"id\":" + id + ",\"op\":\"" + op + "\",\"offset\":" + offset + "}"));
    }

    private void finish(String result) {
        if (job == null) return;
        int id = job.id;
        discard();
        reply(id, result, 0);
    }

    private void receive(String raw) {
        try {
            if (raw == null || raw.length() > 66000) { finish("error"); return; }
            JSONObject msg = new JSONObject(raw);
            int id = msg.getInt("id");
            String op = msg.getString("op");
            if ("open".equals(op)) {
                long size = msg.getLong("size");
                if (job != null || selecting || size < 0 || size > DocumentWriter.LIMIT) {
                    reply(id, "error", 0);
                    return;
                }
                job = new Job(id, (int) size);
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(SaveBuffer.mime(msg.getString("type")))
                        .putExtra(Intent.EXTRA_TITLE, SaveBuffer.filename(msg.getString("name")));
                activity.startActivityForResult(intent, CREATE_DOCUMENT);
                selecting = true;
                return;
            }
            if (job == null || job.id != id) return;
            if ("cancel".equals(op)) { discard(); return; }
            if (!"chunk".equals(op) || job.worker == null || job.writing) { finish("error"); return; }
            write(job, msg.getInt("offset"), msg.getString("data"));
        } catch (JSONException | RuntimeException invalid) {
            finish("error");
        }
    }

    void selected(int result, Intent data) {
        if (!selecting) return;
        selecting = false;
        if (job == null) return;
        if (result != Activity.RESULT_OK) { finish("cancel"); return; }
        Uri uri = data == null || data.getClipData() != null ? null : data.getData();
        try {
            if (uri == null || !PickerPolicy.accepts(web.getUrl(), uri.toString(),
                    DocumentsContract.isDocumentUri(activity, uri))) {
                finish("error");
                return;
            }
            job.writer = new DocumentWriter(job.size, () -> activity.getContentResolver().openOutputStream(uri, "wt"));
            job.worker = Executors.newSingleThreadExecutor(r -> new Thread(r, "qclb-document-writer"));
            reply(job.id, "next", 0);
        } catch (RuntimeException invalid) {
            finish("error");
        }
    }

    private void write(Job active, int offset, String encoded) {
        active.writing = true;
        active.worker.execute(() -> {
            if (active.cancelled) return;
            try {
                boolean done = active.writer.append(offset, encoded);
                int next = active.writer.offset();
                activity.runOnUiThread(() -> {
                    if (job != active) return;
                    active.writing = false;
                    if (done) finish("saved");
                    else reply(active.id, "next", next);
                });
            } catch (IOException | RuntimeException failure) {
                activity.runOnUiThread(() -> {
                    if (job == active) finish("error");
                });
            }
        });
    }
}
