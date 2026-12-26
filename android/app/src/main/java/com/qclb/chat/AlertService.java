package com.qclb.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;

import org.json.JSONException;

import java.io.IOException;
import java.util.List;
import java.util.Set;
import java.util.function.Consumer;

/** Opt-in, process-local, non-sticky. Neither intents nor storage contain credentials. */
public final class AlertService extends Service {
    private static final String RUNNING = "qclb-status", EVENTS = "qclb-activity";
    private static final int STATUS_ID = 10, EVENT_ID = 11;
    private static final String STOP = "com.qclb.chat.STOP_ALERTS";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    // All changes to the active session and notifications happen on the main thread.
    private static Session current;
    private static boolean visible;
    private NotificationManager manager;
    private Session running;

    static final class Session {
        final AlertFeed feed;
        final Consumer<String> report;
        volatile boolean closed;
        Set<String> muted;
        Thread worker;
        String last;

        Session(AlertFeed feed, Set<String> muted, Consumer<String> report) {
            this.feed = feed;
            this.muted = muted;
            this.report = report;
        }

        void close(String state) {
            if (closed) return;
            closed = true;
            if (worker != null) worker.interrupt();
            new Thread(feed::revoke, "qclb-release-alerts").start();
            report.accept(state);
        }
    }

    static void visible(Context context, boolean value) {
        visible = value;
        if (value) context.getSystemService(NotificationManager.class).cancel(EVENT_ID);
    }

    static boolean permitted(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(EVENTS);
        return manager.areNotificationsEnabled() &&
                (channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
    }

    static void start(Context context, Session session) {
        if (current != null) current.close("stopped");
        current = session;
        try {
            context.startForegroundService(new Intent(context, AlertService.class));
        } catch (RuntimeException restricted) {
            current = null;
            session.close("error");
        }
    }

    static void stop(Context context, Session session) {
        if (session == null || current != session) return;
        current = null;
        session.close("stopped");
        context.getSystemService(NotificationManager.class).cancel(EVENT_ID);
        context.stopService(new Intent(context, AlertService.class));
    }

    private Notification.Builder base(String channel) {
        Intent open = new Intent(this, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent launch = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, channel)
                .setSmallIcon(R.drawable.ic_notification).setContentTitle(getString(R.string.app_name))
                .setContentIntent(launch).setVisibility(Notification.VISIBILITY_PRIVATE);
    }

    private Notification status(boolean offline) {
        Intent stop = new Intent(this, AlertService.class).setAction(STOP);
        PendingIntent action = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE);
        return base(RUNNING).setOngoing(true).setOnlyAlertOnce(true)
                .setContentText(getString(offline ? R.string.alert_retry : R.string.alert_running))
                .addAction(new Notification.Action.Builder(null, getString(R.string.alert_stop), action).build())
                .build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction()) || current == null) {
            stop(this, current);
            stopSelf();
            return START_NOT_STICKY;
        }
        Session session = current;
        if (session == running) return START_NOT_STICKY;
        running = session;
        manager = getSystemService(NotificationManager.class);
        try {
            manager.createNotificationChannel(new NotificationChannel(RUNNING, getString(R.string.alert_status),
                    NotificationManager.IMPORTANCE_LOW));
            manager.createNotificationChannel(new NotificationChannel(EVENTS, getString(R.string.alert_channel),
                    NotificationManager.IMPORTANCE_DEFAULT));
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(STATUS_ID, status(false), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else startForeground(STATUS_ID, status(false));
            if (!permitted(this)) { end(session, "denied"); return START_NOT_STICKY; }
        } catch (RuntimeException restricted) {
            end(session, "error");
            return START_NOT_STICKY;
        }
        session.worker = new Thread(() -> poll(session), "qclb-alerts");
        session.worker.start();
        announce(session, "running", null);
        return START_NOT_STICKY;
    }

    private void poll(Session session) {
        int delay = 1000;
        long deadline = SystemClock.elapsedRealtime() + 6 * 3600000L;
        while (!session.closed && SystemClock.elapsedRealtime() < deadline) {
            try {
                long start = SystemClock.elapsedRealtime();
                List<String> tags = session.feed.poll();
                MAIN.post(() -> announce(session, "running", tags));
                delay = 1000;
                if (tags.isEmpty() && SystemClock.elapsedRealtime() - start < 1000) SystemClock.sleep(1000);
            } catch (AlertFeed.Ended expired) {
                break;
            } catch (IOException network) {
                MAIN.post(() -> announce(session, "retry", null));
                try { Thread.sleep(delay); }
                catch (InterruptedException stopped) { return; }
                delay = Math.min(60000, delay * 2);
            } catch (JSONException | RuntimeException invalid) {
                MAIN.post(() -> end(session, "error"));
                return;
            }
        }
        MAIN.post(() -> end(session, "expired"));
    }

    private void announce(Session session, String state, List<String> tags) {
        if (session != current || session.closed) return;
        if (!permitted(this)) { end(session, "denied"); return; }
        try {
            if (!state.equals(session.last)) {
                manager.notify(STATUS_ID, status("retry".equals(state)));
                session.last = state;
                session.report.accept(state);
            }
            if (!visible && tags != null && !session.muted.containsAll(tags)) {
                manager.notify(EVENT_ID, base(EVENTS).setContentText(getString(R.string.alert_new))
                        .setAutoCancel(true).setCategory(Notification.CATEGORY_MESSAGE).build());
            }
        } catch (SecurityException denied) { end(session, "denied"); }
    }

    private void end(Session session, String state) {
        if (session == null || session != current) return;
        current = null;
        session.close(state);
        manager.cancel(EVENT_ID);
        stopSelf();
    }

    @Override public void onTimeout(int startId, int type) {
        end(running, "expired");
        stopSelf();
    }

    @Override public void onDestroy() {
        if (running != null && current == running) {
            current = null;
            running.close("stopped");
            manager.cancel(EVENT_ID);
        }
        running = null;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
