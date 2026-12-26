package com.qclb.chat;

import android.Manifest;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

/** The UI asks for OS permission first. The feed only gets a scoped ticket and opaque mute tags. */
final class AlertBridge {
    static final int NOTIFICATIONS = 504;
    private final MainActivity activity;
    private final WebView web;
    private WebMessagePort port;
    private int current;
    private boolean resumed;
    private boolean prompting;
    private boolean approved;
    private AlertService.Session session;

    AlertBridge(MainActivity activity, WebView web) {
        this.activity = activity;
        this.web = web;
    }

    void connect() {
        if (port != null || !ShellPolicy.HOME.equals(web.getUrl())) return;
        WebMessagePort[] pair = web.createWebMessageChannel();
        port = pair[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort source, WebMessage message) {
                if (source == port && ShellPolicy.HOME.equals(web.getUrl())) receive(message.getData());
            }
        });
        web.postWebMessage(new WebMessage("qclb-alerts-v1", new WebMessagePort[]{pair[1]}),
                Uri.parse(ShellPolicy.ORIGIN));
    }

    void disconnect() {
        if (port != null) port.close();
        port = null;
        reset();
    }

    void resume() {
        resumed = true;
        AlertService.visible(activity, true);
        if (session != null && !AlertService.permitted(activity)) fail("denied");
        else if (current != 0 && !prompting && !approved && session == null) permissionResult();
    }

    void pause() { resumed = false; }

    void permissionResult() {
        prompting = false;
        if (current == 0 || !resumed) return;
        if (!AlertService.permitted(activity)) { fail("denied"); return; }
        approved = true;
        reply("allowed");
    }

    private void reply(String op) {
        if (port != null && current != 0)
            port.postMessage(new WebMessage("{\"id\":" + current + ",\"op\":\"" + op + "\"}"));
    }

    private void reset() {
        current = 0;
        approved = false;
        AlertService.stop(activity, session);
        session = null;
    }

    private void fail(String op) {
        reply(op);
        reset();
    }

    private static Set<String> muted(JSONObject message) throws JSONException {
        Set<String> result = new HashSet<>();
        JSONArray values = message.getJSONArray("muted");
        if (values.length() > 2048) throw new JSONException("Too many mute tags");
        for (int i = 0; i < values.length(); i++) result.add(AlertFeed.tag(values.getString(i)));
        return result;
    }

    private void receive(String raw) {
        try {
            if (raw == null || raw.length() > 100000) { fail("error"); return; }
            JSONObject message = new JSONObject(raw);
            int id = message.getInt("id");
            String op = message.getString("op");
            if ("permission".equals(op) && id > 0 && current == 0) {
                current = id;
                if (prompting || !resumed) { fail("error"); return; }
                if (Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
                    prompting = true;
                    activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS);
                } else permissionResult();
                return;
            }
            if (id <= 0 || id != current) return;
            if ("stop".equals(op)) { fail("stopped"); return; }
            if ("mute".equals(op) && session != null) {
                session.muted = muted(message);
                return;
            }
            if (!"start".equals(op) || !approved || !resumed || session != null) { fail("error"); return; }
            approved = false;
            session = new AlertService.Session(activity.alertFeed(message.getString("ticket")), muted(message), state -> {
                if (current != id) return;
                reply(state);
                if (!"running".equals(state) && !"retry".equals(state)) reset();
            });
            AlertService.start(activity, session);
        } catch (JSONException | RuntimeException invalid) {
            fail("error");
        }
    }
}
