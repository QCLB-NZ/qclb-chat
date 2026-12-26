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
import java.io.OutputStream;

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
        Uri uri;
        SaveBuffer buffer;
        boolean writing;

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
        if (job != null && job.buffer != null && !job.writing) job.buffer.clear();
        job = null;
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
                int size = msg.getInt("size");
                if (job != null || selecting || size < 0 || size > SaveBuffer.MAX_SIZE) {
                    reply(id, "error", 0);
                    return;
                }
                job = new Job(id, size);
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(SaveBuffer.mime(msg.getString("type")))
                        .putExtra(Intent.EXTRA_TITLE, SaveBuffer.filename(msg.getString("name")));
                activity.startActivityForResult(intent, CREATE_DOCUMENT);
                selecting = true;
                return;
            }
            if (job == null || job.id != id || job.writing) return;
            if ("cancel".equals(op)) { discard(); return; }
            if (!"chunk".equals(op) || job.buffer == null) { finish("error"); return; }
            if (job.buffer.append(msg.getInt("offset"), msg.getString("data"))) {
                write(job);
            } else {
                reply(job.id, "next", job.buffer.offset());
            }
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
            job.uri = uri;
            job.buffer = new SaveBuffer(job.size);
            reply(job.id, "next", 0);
        } catch (RuntimeException invalid) {
            finish("error");
        }
    }

    private void write(Job active) {
        active.writing = true;
        new Thread(() -> {
            String result;
            try (OutputStream out = activity.getContentResolver().openOutputStream(active.uri, "wt")) {
                if (out == null) throw new IOException();
                out.write(active.buffer.complete());
                result = "saved";
            } catch (IOException | RuntimeException failure) {
                result = "error";
            } finally {
                active.buffer.clear();
            }
            String status = result;
            activity.runOnUiThread(() -> {
                if (job == active) finish(status);
            });
        }, "qclb-document-writer").start();
    }
}
