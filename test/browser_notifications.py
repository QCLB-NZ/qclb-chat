"""One origin, multiple receiving accounts and tabs, and a separate sender."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from time import monotonic
from playwright.sync_api import expect, sync_playwright
from browser_recovery import fail_next_write

root = Path(__file__).resolve().parents[1]


def run(browser, base):
    shared = browser.new_context(permissions=['notifications'])
    errors = []

    def sign_in(page, name, *, register=True):
        page.set_default_timeout(15000)
        page.on('pageerror', lambda err: errors.append(err.name))
        page.goto(base)
        page.evaluate('navigator.serviceWorker.ready')
        if register:
            page.click('#tab-register')
            page.fill('#f-password2', 'notification-only')
        page.fill('#f-username', name)
        page.fill('#f-password', 'notification-only')
        page.click('#auth-submit')
        expect(page.locator('#connection')).to_contain_text('已连接')
        return page

    a = sign_in(shared.new_page(), 'alice')
    c = sign_in(shared.new_page(), 'carol')
    b = sign_in(browser.new_page(), 'bob')
    b.click('[data-thread=alice]')
    # Headless Chromium reports all tabs visible. Only emulate visibility,
    # keeping ServiceWorkerRegistration, notifications and clients real.
    a.evaluate("""() => {
        window.testHidden = true;
        Object.defineProperty(document, 'hidden', {get: () => window.testHidden});
    }""")

    def send(text):
        b.fill('#send-text', text)
        b.click('#send-btn')
        expect(b.locator('#queue')).to_be_empty()

    def notices(count):
        # Poll completed snapshots. Some Playwright versions accept a pending
        # Promise as truthy even when its eventual result is false.
        deadline = monotonic() + 15
        while True:
            snapshot = a.evaluate('''async () =>
              (await (await navigator.serviceWorker.ready).getNotifications())
                .map(n => ({body:n.body, data:n.data, tag:n.tag}))''')
            if len(snapshot) == count:
                return snapshot
            if monotonic() >= deadline:
                raise AssertionError(f'Expected {count} notifications, got {len(snapshot)}')
            a.wait_for_timeout(50)

    c.bring_to_front()
    send('notification text stays private')
    [notice] = notices(1)
    assert 'bob' in notice['body'] and 'notification text' not in str(notice)
    assert all(s not in notice['tag'] + str(notice['data']) for s in ('alice','bob','carol'))
    worker = shared.service_workers[0]
    worker.evaluate("""async () => {
        const [n] = await registration.getNotifications();
        self.dispatchEvent(new NotificationEvent('notificationclick', {notification:n}));
    }""")
    expect(a.locator('#peer-name')).to_have_text('bob')
    expect(c.locator('#conv-box')).to_be_hidden()
    notices(0)
    send('read elsewhere')
    notices(1)
    a.evaluate("window.testHidden=false;document.dispatchEvent(new Event('visibilitychange'))")
    expect(b.locator('[data-sent]').last).to_have_text('已读')
    notices(0)
    a.evaluate('window.testHidden=true')
    send('dismiss on preference change')
    notices(1)
    a.click('#conversation-settings')
    a.check('#pref-private')
    # An older tab's queued event can arrive after Alice enabled privacy.
    a.evaluate("""() => window.dispatchEvent(new StorageEvent('storage', {
        storageArea:localStorage, key:'qclb.preferences.v1.alice', newValue:'[]'
    }))""")
    expect(a.locator('#pref-private')).to_be_checked()
    notices(0)

    # Pin in a second tab before it receives the first tab's mute event.
    stale = shared.new_page()
    stale.add_init_script("""window.addEventListener('storage', e => {
        if (e.key === 'qclb.preferences.v1.alice') e.stopImmediatePropagation();
    })""")
    sign_in(stale, 'alice', register=False)
    stale.click('[data-thread=bob]')
    stale.click('#conversation-settings')
    a.check('#pref-mute')
    stale.wait_for_function("""() => JSON.parse(localStorage['qclb.preferences.v1.alice'])
        .some(p => p.name === 'bob' && p.muted)""")
    expect(stale.locator('#pref-mute')).not_to_be_checked()
    stale.check('#pref-pin')
    for control in ('pin', 'mute', 'private'):
        expect(stale.locator('#pref-' + control)).to_be_checked()
    assert stale.evaluate("""() => JSON.parse(localStorage['qclb.preferences.v1.alice'])
        .some(p => p.name === 'bob' && p.pinned && p.muted && p.private)""")
    # A rejected change also needs to restore the most recently saved settings.
    expect(a.locator('#pref-pin')).to_be_checked()
    a.uncheck('#pref-pin')
    fail_next_write(stale, 'qclb.preferences.v1.alice')
    stale.click('#pref-private')
    expect(stale.locator('#toast')).to_contain_text('未保存')
    expect(stale.locator('#pref-private')).to_be_checked()
    expect(stale.locator('#pref-pin')).not_to_be_checked()
    stale.uncheck('#pref-mute')
    stale.close()
    expect(a.locator('#pref-mute')).not_to_be_checked()
    expect(a.locator('#pref-pin')).not_to_be_checked()
    expect(a.locator('#pref-private')).to_be_checked()
    a.click('#conversation-close')
    send('hidden message')
    [private] = notices(1)
    assert private['body'] == '收到一条加密消息'
    assert all(s not in str(private) for s in ['alice','bob','carol','hidden message'])
    b.once('dialog', lambda d: d.accept())
    b.locator('[data-recall]').last.click()
    expect(a.locator('.recalled')).to_contain_text('bob撤回')
    notices(0)
    send('dismiss on sign out')
    notices(1)
    a.click('#account-open')
    a.click('#btn-logout')
    expect(a.locator('#auth-view')).to_be_visible()
    notices(0)
    expect(c.locator('#conv-box')).to_be_hidden()
    assert not errors, errors
    print('PWA notifications, scoped click, read, hidden sender, recall and logout OK', flush=True)


def main():
    expect.set_options(timeout=12000)
    with tempfile.TemporaryDirectory() as data, sync_playwright() as pw:
        env = dict((k, v) for k, v in os.environ.items() if not k.upper().startswith('QCLB_'))
        env.update(HOST='127.0.0.1', PORT='0', QCLB_DATA_DIR=data, QCLB_INVITE='', QCLB_EXPERIMENTAL_MLS='0')
        service = subprocess.Popen(['node','server.js'], env=env, stdout=subprocess.PIPE, cwd=root)
        try:
            match = re.search(rb'listening on (http://127\.0\.0\.1:\d+) ', service.stdout.readline())
            binary = os.getenv('QCLB_TEST_CHROMIUM') or (None if os.getenv('CI') else shutil.which('chromium'))
            browser = pw.chromium.launch(executable_path=binary, channel=None if binary else 'chromium')
            try:
                run(browser, match[1].decode())
            finally:
                browser.close()
        finally:
            service.terminate()
            service.wait()


if __name__ == '__main__':
    main()
