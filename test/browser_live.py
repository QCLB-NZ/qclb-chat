"""Two isolated clients on a disposable, opt-in MLS server. Never contact production."""
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]


def run(browser, base, folder):
    errors, requests = [], []

    def register(name, width):
        page = browser.new_page(viewport={'width': width, 'height': 600})
        page.set_default_timeout(12000)
        page.on('pageerror', lambda err: errors.append(err.name))
        page.on('request', lambda req: requests.append(req.post_data) if req.post_data else None)
        if name == 'second':
            page.clock.install()
        page.goto(base)
        page.click('#tab-register')
        page.fill('#f-username', name)
        page.fill('#f-password', 'demo-only-12345')
        page.fill('#f-password2', 'demo-only-12345')
        page.click('#auth-submit')
        expect(page.locator('#connection')).to_contain_text('已连接')
        return page

    a, b = register('first', 1024), register('second', 320)
    for page, peer in [(a, 'second'), (b, 'first')]:
        page.click(f'[data-thread={peer}]')
        page.fill('#send-text', 'private ordinary draft')
    normal = (Path(folder) / 'db.json').read_bytes()

    def offer():
        a.click('#conversation-settings')
        a.click('#live-start')
        expect(a.locator('#live-confirm')).to_be_disabled()
        a.check('#live-verified')
        a.click('#live-confirm')
        expect(b.locator('#live-notice')).to_be_visible()
        b.click('#live-notice')
        expect(b.locator('#live-confirm')).to_be_disabled()
        expect(b.locator('#live-peer-key')).to_have_text(a.locator('#me-fp').text_content())
        expect(a.locator('#live-peer-key')).to_have_text(b.locator('#me-fp').text_content())
        assert b.locator('#live-dialog').evaluate('d => d.scrollWidth <= d.clientWidth')

    def accept():
        b.check('#live-verified')
        b.click('#live-confirm')
        for page in [a,b]:
            expect(page.locator('#live-room')).to_be_visible()
            expect(page.locator('#live-status')).to_contain_text('MLS 已连接')
            expect(page.locator('#live-list')).to_be_empty()
            expect(page.locator('#live-send')).to_be_in_viewport()

    offer()
    b.click('#live-reject')
    expect(a.locator('#live-dialog')).to_be_hidden()
    expect(b.locator('#live-notice')).to_be_hidden()
    offer()
    accept()

    attempts = []

    def drop_reply(route):
        body = route.request.post_data_json
        if body['action'] == 'send' and body['n'] == 2:
            attempts.append(body)
            if len(attempts) == 1:
                assert route.fetch().ok
                route.fulfill(status=503, json={'error': 'lost acknowledgement'})
                return
        route.continue_()

    a.route('**/api/live', drop_reply)
    text = 'private-live-only <img> 你好'
    a.fill('#live-input', text)
    a.press('#live-input', 'Enter')
    for page in [a,b]:
        expect(page.locator('#live-list li')).to_have_text([text])
        expect(page.locator('#live-list img')).to_have_count(0)
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    a.unroute('**/api/live', drop_reply)

    reply = 'temporary second device 🌱'
    b.fill('#live-input', reply)
    b.click('#live-send')
    for page in [a,b]:
        expect(page.locator('#live-list li')).to_have_text([text,reply])
        expect(page.locator('#messages')).to_be_empty()
        expect(page.locator('#queue')).to_be_empty()
        expect(page.locator('#send-text')).to_have_value('private ordinary draft')
        stored = page.evaluate('JSON.stringify([localStorage,sessionStorage])')
        assert not any(secret in stored for secret in [text,reply])
    assert not any(secret in body for body in requests for secret in [text,reply,'private-live-only'])
    assert normal == (Path(folder) / 'db.json').read_bytes()
    b.fill('#live-input', 'discard me')
    b.keyboard.press('Escape')
    for page in [a,b]:
        expect(page.locator('#live-dialog')).to_be_hidden()
        expect(page.locator('#live-list')).to_be_empty()
        expect(page.locator('#live-input')).to_have_value('')
        expect(page.locator('#send-text')).to_have_value('private ordinary draft')
    offer()
    accept()
    b.evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide'))")
    expect(b.locator('#live-dialog')).to_be_hidden()
    expect(a.locator('#live-dialog')).to_be_hidden()
    # Simulate clicking before a delayed background timer gets a turn.
    offer()
    b.check('#live-verified')
    assert b.evaluate("""() => {
        const now = Date.now;
        try {
            Date.now = () => now() + 121000;
            document.getElementById('live-confirm').click();
            return !document.getElementById('live-dialog').open &&
                   document.getElementById('live-notice').hidden;
        } finally { Date.now = now; }
    }""")
    a.click('#live-close')
    # Leave the invitation pending without another server update.
    offer()
    b.click('#live-close')
    b.context.set_offline(True)
    try:
        b.click('#conversation-settings')
        b.clock.fast_forward(60000)
        expect(b.locator('#live-start')).to_have_text('查看临时邀请')
        b.clock.fast_forward(61000)
        expect(b.locator('#live-start')).to_have_text('临时单聊 · 实验')
        for button in ['#live-notice', '#live-inbox']:
            expect(b.locator(button)).to_be_hidden()
            expect(b.locator(button)).to_be_empty()
        b.click('#conversation-close')
        a.click('#live-close')
    finally:
        b.clock.set_system_time(datetime.now(timezone.utc))
        b.context.set_offline(False)
    offer()
    accept()
    a.fill('#live-input', 'temporary unsent text')
    # Reset only the disposable second test account through the real recovery UI.
    replacement = browser.new_page()
    replacement.goto(base)
    replacement.fill('#f-username', 'second')
    replacement.fill('#f-password', 'demo-only-12345')
    replacement.click('#auth-submit')
    replacement.click('#recovery-summary')
    replacement.fill('#recovery-name', 'second')
    replacement.click('#recovery-submit')
    expect(replacement.locator('#connection')).to_contain_text('已连接')
    expect(b.locator('#auth-view')).to_be_visible()
    expect(a.locator('#key-warn')).to_be_visible()
    for page in (a,b):
        expect(page.locator('#live-dialog')).to_be_hidden()
        expect(page.locator('#live-input')).to_have_value('')
        expect(page.locator('#live-list')).to_be_empty()
    a.click('#conversation-settings')
    expect(a.locator('#live-start')).to_be_disabled()
    assert not errors, errors
    print('two-device MLS, explicit consent, lost ACK, isolation, offline invitation expiry, fresh setup and key reset OK', flush=True)


def main():
    expect.set_options(timeout=12000)
    with tempfile.TemporaryDirectory() as data, sync_playwright() as pw:
        env = dict((k, v) for k, v in os.environ.items() if not k.upper().startswith('QCLB_'))
        env.update(HOST='127.0.0.1', PORT='0', QCLB_DATA_DIR=data, QCLB_INVITE='', QCLB_EXPERIMENTAL_MLS='1')
        service = subprocess.Popen(['node','server.js'], env=env, stdout=subprocess.PIPE, cwd=root)
        try:
            match = re.search(rb'listening on (http://127\.0\.0\.1:\d+) ', service.stdout.readline())
            binary = os.getenv('QCLB_TEST_CHROMIUM') or (None if os.getenv('CI') else shutil.which('chromium'))
            browser = pw.chromium.launch(executable_path=binary, channel=None if binary else 'chromium')
            try:
                run(browser, match[1].decode(), data)
            finally:
                browser.close()
        finally:
            service.terminate()
            service.wait()


if __name__ == '__main__':
    main()
