package com.qclb.chat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

import javax.net.ssl.HttpsURLConnection;

/** Deliberately has no API for reading chat messages, keys or account data. */
class AlertFeed {
    private static final Pattern TAG = Pattern.compile("[A-Za-z0-9_-]{43}");
    private final String ticket;
    private long since;
    private volatile HttpsURLConnection pending;

    static final class Ended extends IOException {}

    AlertFeed(String ticket) {
        if (!ticket.matches("a1\\.[A-Za-z0-9_-]{43}")) throw new IllegalArgumentException();
        this.ticket = ticket;
    }

    private HttpsURLConnection open(String path, String method) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(ShellPolicy.ORIGIN + "/api/alerts" + path).openConnection();
        connection.setRequestMethod(method);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(10000);
        connection.setReadTimeout("GET".equals(method) ? 35000 : 10000);
        connection.setRequestProperty("Authorization", "Bearer " + ticket);
        return connection;
    }

    static String tag(String raw) {
        if (!TAG.matcher(raw).matches()) throw new IllegalArgumentException();
        return raw;
    }

    List<String> parse(String body) throws JSONException {
        JSONArray events = new JSONObject(body).getJSONArray("events");
        if (events.length() > 100) throw new JSONException("Too many events");
        long next = since;
        List<String> tags = new ArrayList<>();
        for (int i = 0; i < events.length(); i++) {
            JSONObject event = events.getJSONObject(i);
            long id = event.getLong("id");
            if (id <= next) throw new JSONException("Invalid cursor");
            next = id;
            tags.add(tag(event.getString("tag")));
        }
        since = next;
        return tags;
    }

    List<String> poll() throws IOException, JSONException {
        HttpsURLConnection connection = open("?since=" + since + "&wait=25", "GET");
        pending = connection;
        try {
            int status = connection.getResponseCode();
            if (status == 401 || status == 403 || status == 404) throw new Ended();
            if (status != 200) throw new IOException();
            try (InputStream in = connection.getInputStream()) {
                ByteArrayOutputStream data = new ByteArrayOutputStream();
                byte[] buffer = new byte[2048];
                int count;
                while ((count = in.read(buffer)) != -1) {
                    if (data.size() + count > 16384) throw new IOException();
                    data.write(buffer, 0, count);
                }
                return parse(data.toString(StandardCharsets.UTF_8.name()));
            }
        } finally {
            pending = null;
            connection.disconnect();
        }
    }

    // Called on a separate worker. A temporary outage is bounded by server-side expiry.
    void revoke() {
        HttpsURLConnection current = pending;
        if (current != null) current.disconnect();
        try {
            HttpsURLConnection connection = open("", "DELETE");
            try { connection.getResponseCode(); }
            finally { connection.disconnect(); }
        } catch (IOException ignored) { }
    }
}
