"""Optional integration test: Python Playwright and Chromium, no production accounts."""
import base64
import json
import re
import os
import shutil
import subprocess
import tempfile
import traceback
from contextlib import contextmanager
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from browser_recovery import fail_next_write, test_recovery
from browser_voice import test_voice
from browser_timeline import test_timeline, test_search
from browser_invites import test_invites
from browser_moderation import test_moderation
from browser_upload import test_upload

root = Path(__file__).resolve().parents[1]
password = 'example-test-only'
png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')


def paste_image(page, mime='image/png', count=1, text='', oversized=False, target='#send-text'):
    # Synthetic paste events leave the system clipboard untouched.
    return page.locator(target).evaluate('''(el, {mime, count, text, oversized, png}) => {
        const data = new DataTransfer();
        if (text) data.setData('text/plain', text);
        const bytes = oversized ? new Uint8Array(8 * 1048576 + 1) :
            Uint8Array.from(atob(png), c => c.charCodeAt(0));
        for (let i = 0; i < count; i++)
            data.items.add(new File([bytes], (i ? 'second' : 'secret-photo') + '.' + mime.split('/')[1], {type:mime}));
        return !el.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData:data, bubbles:true, cancelable:true
        }));
    }''', dict(mime=mime, count=count, text=text, oversized=oversized,
               png=base64.b64encode(png).decode()))


def drop_file(page, kind='single', target='#send-text'):
    return page.locator(target).evaluate("""(el, kind) => {
        const data = new DataTransfer();
        if (kind === 'text') data.setData('text/plain', 'ordinary text');
        else {
            const content = kind === 'large' ? new Uint8Array(8 * 1048576 + 1) : 'hello';
            data.items.add(new File([content], 'report.txt'));
            if (kind === 'multiple') data.items.add(new File(['extra'], 'extra.txt'));
        }
        // Chromium returns fresh item wrappers when reading data.items.
        const original = DataTransferItem.prototype.webkitGetAsEntry;
        try {
            if (kind === 'directory') DataTransferItem.prototype.webkitGetAsEntry = () => ({isDirectory:true});
            return ['dragover', 'drop'].map(type => !el.dispatchEvent(new DragEvent(type, {
                dataTransfer:data, bubbles:true, cancelable:true
            })));
        } finally {
            DataTransferItem.prototype.webkitGetAsEntry = original;
        }
    }""", kind)


def hold_download(page, button):
    page.evaluate("""() => {
        const original = window.fetch;
        window.fetch = (url, options) => {
            if (!String(url).startsWith('/api/files?message=')) return original(url, options);
            window.fetch = original;
            window.heldSignal = options.signal;
            return new Promise((_, reject) => options.signal.addEventListener('abort',
                () => reject(options.signal.reason)));
        };
    }""")
    button.click()
    assert page.evaluate('!heldSignal.aborted')


def capture_download_timer(page):
    # Drive just the download deadline, without advancing polls or retention.
    page.evaluate("""() => {
        delete window.expireDownload;
        const original = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => {
            if (ms === 120000) {
                window.setTimeout = original;
                window.expireDownload = fn;
            }
            return original(fn, ms, ...args);
        };
    }""")


def test_download_timeout(page):
    start = page.get_by_text('下载 · secret-doc.txt', exact=True)
    capture_download_timer(page)
    hold_download(page, start)
    assert page.evaluate("typeof expireDownload === 'function'")
    page.evaluate('expireDownload()')
    assert page.evaluate('heldSignal.aborted')
    expect(start).to_be_visible()
    expect(page.locator('#toast')).to_have_text('附件下载超时，请重试')


def test_cancel_download(page, timeout=False):
    # Deliver the old body after retrying. It must not overwrite the retry or save.
    page.evaluate("""() => {
        const original = window.fetch;
        window.fetch = async (url, options) => {
            if (!String(url).startsWith('/api/files?message=')) return original(url, options);
            window.fetch = original;
            window.firstSignal = options.signal;
            let ready;
            window.bodyReady = new Promise(resolve => { ready = resolve; });
            const body = await (await original(url, options)).arrayBuffer();
            return {ok:true, arrayBuffer:() => new Promise(resolve => {
                window.finishBody = () => resolve(body);
                ready();
            })};
        };
    }""")
    start = page.get_by_text('下载 · secret-doc.txt', exact=True)
    cancel = page.get_by_text('取消下载 · secret-doc.txt', exact=True)
    if timeout:
        capture_download_timer(page)
    start.click()
    page.evaluate('window.bodyReady')
    if timeout:
        page.evaluate('expireDownload()')
        expect(page.locator('#toast')).to_have_text('附件下载超时，请重试')
    else:
        cancel.click()
    assert page.evaluate('firstSignal.aborted')
    hold_download(page, start)
    page.evaluate('finishBody()')
    expect(cancel).to_be_visible()
    contact(page, 'bob')
    assert page.evaluate('heldSignal.aborted')
    expect(page.locator('#toast')).not_to_contain_text('附件不可用')
    contact(page, 'Secret team')
    if timeout:
        return
    with page.expect_download() as download:
        start.click()
    assert download.value.path().read_bytes() == b'file content test'*16000


def test_attachment_draft(page):
    uploads = []

    def watch_uploads(request):
        if request.method == 'POST' and '/api/files' in request.url:
            uploads.append(request.url)

    page.on('request', watch_uploads)
    summary = page.locator('#draft-summary')
    quote = summary.inner_text()
    assert 'private text' in quote
    assert drop_file(page, 'text') == [False, False]
    assert drop_file(page, target='body') == [True, True]
    expect(summary).to_have_text(quote)
    for kind in ['multiple', 'directory']:
        assert drop_file(page, kind) == [True, True]
        expect(page.locator('#toast')).to_contain_text('只拖入一个文件')
        expect(summary).to_have_text(quote)
    assert drop_file(page, 'large') == [True, True]
    expect(page.locator('#toast')).to_contain_text('附件最大')
    expect(summary).to_have_text(quote)
    assert drop_file(page, target='#send-form') == [True, True]
    expect(summary).to_have_text(quote + ' · report.txt')
    expect(page.locator('#send-text')).to_have_value('unsent draft')
    page.click('#clear-draft')
    page.locator('.meta').last.get_by_text('回复').click()
    assert not paste_image(page, target='body')
    assert not paste_image(page, text='ordinary text')
    assert not paste_image(page, count=2)
    assert not paste_image(page, mime='image/svg+xml')
    assert paste_image(page, oversized=True)
    expect(page.locator('#toast')).to_contain_text('附件最大')
    expect(summary).to_have_text(quote)
    for mime in ['image/jpeg', 'image/webp']:
        assert paste_image(page, mime=mime)
        expect(summary).to_have_text(quote + ' · secret-photo.' + mime.split('/')[1])
        assert drop_file(page) == [True, True]
        expect(page.locator('#toast')).to_contain_text('已有附件')
        expect(summary).to_have_text(quote + ' · secret-photo.' + mime.split('/')[1])
        assert paste_image(page)
        expect(page.locator('#toast')).to_contain_text('已有附件')
        expect(summary).to_have_text(quote + ' · secret-photo.' + mime.split('/')[1])
        expect(page.locator('#send-text')).to_have_value('unsent draft')
        page.click('#clear-draft')
        page.locator('.meta').last.get_by_text('回复').click()
    page.remove_listener('request', watch_uploads)
    assert not uploads
    print('file drop, image paste, text fallback, limits and quote preservation OK', flush=True)


def contact(page, name):
    page.locator('#contacts li').filter(has_text=re.compile(r'^(?:群 · )?' + re.escape(name))).first.click()


def send(page, text):
    page.fill('#send-text', text)
    expect(page.locator('#send-text')).to_have_value(text)
    page.click('#send-btn')
    expect(page.locator('.mine .bubble').last).to_contain_text(text)


def react(page, emoji):
    page.locator('.meta').last.get_by_text('回应', exact=True).click()
    page.locator('#reaction-options').get_by_text(emoji, exact=True).click()
    expect(page.locator('#reaction-dialog')).not_to_be_visible()


def test_leave(owner, bob, carol):
    contact(owner, 'Secret team')
    contact(carol, 'Secret team')
    if bob.locator('#btn-back').is_visible():
        bob.click('#btn-back')
    contact(bob, 'Secret team')
    owner.click('#group-edit')
    expect(owner.locator('#group-leave')).not_to_be_visible()
    for member in (bob, carol):
        expect(member.locator('#peer-name')).to_have_text('Secret team')
        member.click('#group-edit')
        expect(member.locator('#group-save')).not_to_be_visible()
        member.once('dialog', lambda d: d.accept())
        member.click('#group-leave')
        expect(member.locator('#contacts')).not_to_contain_text('Secret team')
        expect(member.locator('#messages')).to_be_empty()
        if member is bob:
            expect(owner.locator('#group-dialog')).not_to_be_visible()
            expect(owner.locator('#peer-fp')).to_contain_text('2 位')
            expect(carol.locator('#peer-fp')).to_contain_text('2 位')
            send(owner, 'after voluntary leave')
            expect(carol.locator('.bubble').last).to_have_text('after voluntary leave')
    expect(owner.locator('#peer-fp')).to_contain_text('1 位')
    expect(owner.locator('#peer-name')).to_have_text('Secret team')
    expect(owner.locator('#send-btn')).to_be_disabled()
    owner.click('#group-edit')
    owner.check('#members input[value=bob]')
    owner.click('#group-save')
    contact(bob, 'Secret team')
    expect(bob.locator('.bubble')).to_have_count(0)
    send(bob, 'back again')
    expect(owner.locator('.bubble').last).to_have_text('back again')
    print('two member departures, owner-only group and fresh invitation OK', flush=True)


def check_shell(page):
    # Exercise the installed worker before checking the full cache, including lazy QR imports.
    urls = page.evaluate('''async () => {
        await Promise.all(['/api/config', '/sw.js', '/style.css?preview=1'].map(async path => {
            const res = await fetch(path);
            if (!res.ok) throw new Error('shell fixture unavailable');
            await res.text();
        }));
        const versions = (await caches.keys()).filter(k => k.startsWith('qclb-shell-'));
        if (versions.length !== 1) throw new Error('expected a single active shell');
        const cache = await caches.open(versions[0]);
        return (await cache.keys()).map(r => r.url.slice(location.origin.length));
    }''')
    public = root / 'public'
    expected = {'/', '/index.html', '/style.css', '/manifest.webmanifest'}
    expected.update('/' + f.relative_to(public).as_posix() for f in public.rglob('*.js')
                    if f != public / 'sw.js')
    expected.update(i['src'] for i in json.loads((public / 'manifest.webmanifest').read_text())['icons'])
    assert set(urls) == expected, 'incomplete shell or non-static response in cache'


def test_invite_fallback(browser, url):
    # Missing config does not imply that the site allows open registration.
    page = browser.new_page(viewport={'width':360, 'height':740}, service_workers='block')
    page.route('**/api/config', lambda route: route.abort())
    page.route('**/api/register', lambda route: route.fulfill(status=403, json={'error':'test rejected'}))
    page.goto(url)
    page.click('#tab-register')
    field = page.locator('#f-invite')
    expect(field).to_be_visible()
    assert not field.evaluate('el => el.required')
    page.fill('#f-username', 'offline.config')
    page.fill('#f-password', password)
    page.fill('#f-password2', password)
    for value in ('', 'test-only'):
        field.fill(value)
        with page.expect_request('**/api/register', timeout=10000) as sent:
            page.click('#auth-submit')
        assert sent.value.post_data_json['invite'] == value
        expect(page.locator('#auth-msg')).to_contain_text('test rejected')
        expect(page.locator('#auth-submit')).to_be_enabled()
    page.close()


def check_password_background(page):
    field = page.locator('#f-password')
    toggle = page.locator('#show-pass')
    field.fill(password)
    for event in ('qclb-background', 'pagehide'):
        toggle.click()
        expect(field).to_have_attribute('type', 'text')
        # Neither Android nor a cached page transition needs to fire visibilitychange first.
        assert page.evaluate('''event => {
            window.dispatchEvent(event === 'pagehide'
                ? new PageTransitionEvent(event, { persisted:true }) : new Event(event));
            return !document.hidden && document.querySelector('#f-password').type === 'password';
        }''', event)
        expect(toggle).to_have_attribute('aria-pressed', 'false')
        expect(toggle).to_have_attribute('aria-label', '显示口令')
        expect(toggle).to_have_attribute('title', '显示口令')
        page.evaluate('''() => {
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted:true }));
            document.dispatchEvent(new Event('visibilitychange'));
        }''')
        expect(field).to_have_attribute('type', 'password')
        expect(field).to_have_value(password)
    field.fill('')


def run(browser, url, data):
    errors = []

    # Check the entry UI on a narrow phone without touching real accounts.
    entry = browser.new_page(viewport={'width':320, 'height':568})
    entry.goto(url)
    expect(entry.locator('#auth-submit')).to_be_enabled()
    check_password_background(entry)
    entry.click('#show-pass')
    expect(entry.locator('#f-password')).to_have_attribute('type', 'text')
    entry.click('#tab-register')
    expect(entry.locator('#f-password')).to_have_attribute('type', 'password')
    expect(entry.locator('#tab-register')).to_have_attribute('aria-pressed', 'true')
    expect(entry.locator('#f-password2')).to_be_enabled()
    expect(entry.locator('#f-invite')).to_be_hidden()
    assert entry.evaluate('document.body.scrollWidth <= innerWidth')
    check_password_background(entry)
    entry.fill('#f-password2', 'short')
    entry.click('#tab-login')
    expect(entry.locator('#f-password2')).to_be_disabled()
    expect(entry.locator('#f-password2')).to_have_value('')
    def invalid(field, text):
        entry.click('#auth-submit')
        expect(entry.locator('#auth-msg')).to_contain_text(text)
        expect(entry.locator(field)).to_be_focused()

    invalid('#f-username', '请输入用户名')
    entry.fill('#f-username', '_invalid')
    invalid('#f-username', '字母或数字开头')
    entry.fill('#f-username', 'a' * 33)
    invalid('#f-username', '3–32')
    entry.fill('#f-username', '  ' + 'A' * 32 + '  ')
    invalid('#f-password', '请输入口令')
    expect(entry.locator('#f-username')).to_have_value('a' * 32)
    entry.fill('#f-password', 'short')
    invalid('#f-password', '口令至少 8 位')
    entry.click('#tab-register')
    entry.fill('#f-password', password)
    invalid('#f-password2', '请再次输入口令')
    entry.fill('#f-password2', password + ' ')
    invalid('#f-password2', '两次输入的口令不一致')
    entry.click('#tab-login')
    with entry.expect_file_chooser() as picker:
        entry.click('#import-backup')
    assert picker.value.element.get_attribute('id') == 'f-import'
    entry.close()
    test_invite_fallback(browser, url)

    def register(name, width, *, fail_directory=False):
        context = browser.new_context(viewport={'width': width, 'height': 760}, service_workers='allow')
        page = context.new_page()
        page.set_default_timeout(12000)
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(url)
        page.click('#tab-register')
        page.fill('#f-username', ' ' + name.upper() + ' ')
        if fail_directory:
            fail_next_write(page, 'qclb.known.' + name)
        page.fill('#f-password', password)
        page.fill('#f-password2', password)
        page.click('#auth-submit')
        if fail_directory:
            expect(page.locator('#connection')).to_have_text('本机空间不足 · 正在重试')
            assert page.evaluate("u => localStorage.getItem('qclb.known.' + u) === null", name)
            original_fp = page.locator('#me-fp').inner_text()
        expect(page.locator('#connection')).to_contain_text('已连接')
        if fail_directory:
            expect(page.locator('#me-fp')).to_have_text(original_fp)
            assert page.evaluate("u => !!JSON.parse(localStorage['qclb.known.' + u]).alice", name)
        page.evaluate("""async () => {
            if (navigator.serviceWorker.controller) return;
            await new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error('Service worker did not activate')), 12000);
                navigator.serviceWorker.addEventListener('controllerchange', () => {
                    clearTimeout(t);
                    resolve();
                }, {once:true});
            });
        }""")
        return page

    expect.set_options(timeout=10000)
    a, b, c = register('alice', 1150), register('bob', 390, fail_directory=True), register('carol', 1024)
    a.click('#start-chat')
    expect(a.locator('#contact-filter')).to_be_focused()
    contact(a, 'bob')
    a.fill('#send-text', 'hello ----- world')
    a.locator('#send-text').evaluate('el => el.setSelectionRange(6, 11)')
    a.click('#emoji-toggle')
    a.locator('#emoji-panel').get_by_text('🚀', exact=True).click()
    expect(a.locator('#send-text')).to_have_value('hello 🚀 world')
    expect(a.locator('#emoji-panel')).to_be_hidden()
    a.click('#emoji-toggle')
    a.keyboard.press('Escape')
    expect(a.locator('#emoji-toggle')).to_be_focused()
    contact(a, 'carol')
    expect(a.locator('#send-text')).to_have_value('')
    a.click('[data-filter=drafts]')
    expect(a.locator('#contacts li')).to_have_count(1)
    expect(a.locator('[data-thread=bob] small')).to_have_text('草稿')
    a.fill('#send-text', 'second draft')
    expect(a.locator('#contacts li')).to_have_count(2)
    a.fill('#contact-filter', 'CAR')
    expect(a.locator('#contacts li')).to_have_count(1)
    expect(a.locator('[data-thread=carol]')).to_be_visible()
    a.fill('#send-text', '')
    expect(a.locator('#contacts-empty')).to_have_text('没有匹配的会话')
    a.fill('#contact-filter', '')
    contact(a, 'bob')
    a.click('[data-filter=all]')
    expect(a.locator('#send-text')).to_have_value('hello 🚀 world')
    a.fill('#send-text', 'private draft')
    contact(a, 'carol')
    expect(a.locator('#send-text')).to_have_value('')
    contact(a, 'bob')
    expect(a.locator('#send-text')).to_have_value('private draft')
    send(a, 'private text')
    expect(b.locator('.badge')).to_have_text('1')
    # The first acknowledgement is truncated. The second hangs until cancelled.
    b.evaluate("""() => {
        const original = window.fetch;
        window.receiptProbe = { ids:[] };
        window.fetch = (url, options) => {
            if (url !== '/api/read') return original(url, options);
            const probe = window.receiptProbe;
            probe.ids.push(JSON.parse(options.body).id);
            document.body.dataset.receipt = probe.ids.length;
            if (probe.ids.length === 1) return Promise.resolve(new Response('{'));
            if (probe.ids.length === 2) return new Promise((resolve, reject) => {
                options.signal?.addEventListener('abort', () => {
                    document.body.dataset.receipt = 'aborted';
                    reject(options.signal.reason);
                });
            });
            window.fetch = original;
            return original(url, options);
        };
    }""")
    contact(b, 'alice')
    expect(b.locator('.bubble')).to_have_text('private text')
    expect(b.locator('body')).to_have_attribute('data-receipt', re.compile('^[12]$'))
    b.evaluate("window.dispatchEvent(new Event('online'))")
    expect(b.locator('body')).to_have_attribute('data-receipt', '2', timeout=4000)
    expect(b.locator('body')).to_have_attribute('data-receipt', 'aborted', timeout=15000)
    expect(a.locator('[data-sent]')).to_have_text('已发送')
    b.evaluate("window.dispatchEvent(new Event('online'))")
    expect(a.locator('[data-sent]')).to_have_text('已读')
    attempts = b.evaluate('receiptProbe.ids')
    assert len(attempts) == 3 and len(set(attempts)) == 1
    print('read acknowledgement survives truncated and stalled responses', flush=True)
    b.set_viewport_size({'width':320, 'height':580})
    assert b.evaluate('document.body.scrollWidth <= innerWidth')
    for control in ['#peer-name','#verify','#find','#conversation-settings','#emoji-toggle','#send-btn']:
        expect(b.locator(control)).to_be_in_viewport()
    b.click('#emoji-toggle')
    expect(b.locator('#emoji-panel')).to_be_in_viewport()
    b.click('#send-text')
    expect(b.locator('#emoji-panel')).to_be_hidden()
    b.set_viewport_size({'width':390, 'height':760})
    expect(a.locator('[data-sent]')).to_have_text('已读')
    expect(a.locator('[data-sent] button')).to_have_count(0)
    a.click('#verify')
    b.click('#verify')
    def scan(page, source):
        png_data = source.locator('#verify-code').screenshot()
        page.set_input_files('#verify-file', {'name':'code.png','mimeType':'image/png','buffer':png_data})
    scan(a, a)
    expect(a.locator('#verify-status')).to_contain_text('核验不通过')
    scan(a, b)
    expect(a.locator('#verify-status')).to_have_text('双方账号和指纹一致')
    scan(b, a)
    expect(b.locator('#verify-status')).to_have_text('双方账号和指纹一致')
    expect(b.locator('#verify-accept')).to_be_hidden()
    a.keyboard.press('Escape')
    b.click('#verify-close')
    print('QR mobile/desktop and self-code rejection OK', flush=True)
    b.fill('#send-text', 'unsent draft')
    with b.expect_request(lambda r: r.method == 'POST' and r.url == url + '/api/messages') as posted:
        react(b, '👍')
    assert all(needle not in posted.value.post_data for needle in ['👍', 'reaction', 'unsent draft'])
    expect(a.locator('.reactions button')).to_have_text('👍 1')
    expect(a.locator('.bubble')).to_have_count(1)
    expect(a.locator('.badge')).to_have_count(0)
    expect(b.locator('#send-text')).to_have_value('unsent draft')
    react(b, '🎉')
    expect(a.locator('.reactions button')).to_have_text('🎉 1')
    react(b, '🎉')
    expect(a.locator('.reactions button')).to_have_count(0)
    expect(b.locator('.reactions button')).to_have_count(0)
    print('encrypted reactions, replacement, removal and draft preservation OK', flush=True)
    b.locator('.meta').last.get_by_text('回复').click()
    test_attachment_draft(b)
    with b.expect_request(lambda r: r.method == 'POST' and r.url == url + '/api/messages') as quoted:
        send(b, 'reply 🙂')
    assert all(word not in quoted.value.post_data for word in ['replyTo', 'private text', 'quote'])
    expect(a.locator('blockquote')).to_contain_text('private text')
    for visitor in (a, b):
        visitor.locator('blockquote button').press('Enter')
        expect(visitor.locator('.located .bubble')).to_have_text('private text')
        expect(visitor.locator('.located')).to_be_focused()
        visitor.locator('#jump-reply').press('Enter')
        expect(visitor.locator('.located .bubble')).to_contain_text('reply 🙂')
        expect(visitor.locator('.located')).to_be_focused()
        expect(visitor.locator('#jump-reply')).to_be_hidden()
    a.click('#find')
    expect(a.locator('#search-sender')).to_be_hidden()
    a.fill('#query', 'reply')
    expect(a.locator('#search-hits button')).to_have_count(1)
    expect(a.locator('#search-hits mark')).to_have_text('reply')
    expect(a.locator('#messages')).to_be_hidden()
    a.click('#find')
    # Stay online throughout. Retrying must reuse the identical encrypted request.
    attempts = []
    def temporary_outage(route):
        if route.request.method == 'POST':
            attempts.append(route.request.post_data)
            if len(attempts) == 1:
                route.fulfill(status=503, json={'error': 'temporary outage'})
                return
        route.continue_()
    a.route('**/api/messages', temporary_outage)
    send(a, 'online retry')
    expect(b.locator('.bubble').filter(has_text='online retry')).to_have_count(1)
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    a.unroute('**/api/messages', temporary_outage)
    expect(a.locator('[data-sent]').last).to_have_text('已读')
    wide = a.evaluate('''() => {
        const canvas = document.createElement('canvas');
        canvas.width = 2400;
        canvas.height = 1600;
        return canvas.toDataURL().split(',')[1];
    }''')
    filename = 'x' * 90 + '.png'
    a.set_input_files('#file', {'name':filename, 'mimeType':'image/png', 'buffer':base64.b64decode(wide)})
    send(a, 'temporary message')
    expect(b.locator('.bubble').last).to_contain_text('temporary message')
    b.locator('.meta').last.get_by_text('回复').click()
    expect(b.locator('#draft-summary')).to_contain_text('temporary message')
    expect(b.locator('.image-open')).to_have_count(0)
    b.set_viewport_size({'width':320, 'height':560})
    expect(b.locator('#draft-size')).to_be_hidden()
    b.set_input_files('#file', {'name':filename, 'mimeType':'text/plain', 'buffer':b'x' * 1536})
    b.fill('#send-text', 'caption')
    expect(b.locator('#draft-summary')).to_contain_text('temporary message')
    expect(b.locator('#draft-summary')).to_contain_text(filename)
    expect(b.locator('#draft-size')).to_have_text('1.5 KiB')
    expect(b.locator('#draft-size')).to_be_in_viewport(ratio=1)
    expect(b.locator('#clear-draft')).to_be_in_viewport(ratio=1)
    assert b.locator('#draft').evaluate('e => e.scrollWidth <= e.clientWidth')
    for selector in ('#remove-quote', '#remove-file'):
        expect(b.locator(selector)).to_be_in_viewport(ratio=1)
    b.click('#remove-quote')
    expect(b.locator('#draft-summary')).to_have_text(filename)
    expect(b.locator('#draft-size')).to_have_text('1.5 KiB')
    expect(b.locator('#send-text')).to_have_value('caption')
    expect(b.locator('#remove-file')).to_be_hidden()
    b.locator('.meta').last.get_by_text('回复').click()
    b.click('#remove-file')
    expect(b.locator('#draft-summary')).to_contain_text('temporary message')
    expect(b.locator('#draft-summary')).not_to_contain_text(filename)
    expect(b.locator('#draft-size')).to_be_hidden()
    expect(b.locator('#send-text')).to_have_value('caption')
    expect(b.locator('#remove-quote')).to_be_hidden()
    expect(b.locator('#clear-draft')).to_have_text('取消')
    b.set_input_files('#file', {'name':'tiny.txt', 'mimeType':'text/plain', 'buffer':b'abc'})
    expect(b.locator('#draft-size')).to_have_text('3 字节')
    b.click('#clear-draft')
    expect(b.locator('#draft')).to_be_hidden()
    expect(b.locator('#send-text')).to_have_value('caption')
    b.fill('#send-text', '')
    b.locator('.meta').last.get_by_text('回复').click()
    expect(b.locator('#draft-size')).to_be_hidden()
    expect(b.locator('#draft-summary')).to_contain_text('temporary message')
    b.get_by_text('查看图片 · ' + filename).click()
    b.click('.image-open')
    expect(b.locator('#image-full')).to_have_js_property('naturalWidth', 2400)
    expect(b.locator('#image-close')).to_be_in_viewport()
    assert b.locator('#image-dialog').evaluate('e => e.scrollWidth <= e.clientWidth')
    assert b.locator('#image-full').bounding_box()['width'] > b.locator('.bubble img').bounding_box()['width']
    zoom = b.locator('#image-zoom')
    view = b.locator('#image-view')
    expect(zoom).to_have_text('实际像素')
    zoom.press('Enter')
    expect(zoom).to_have_text('适应屏幕')
    expect(b.locator('#image-full')).to_have_js_property('width', 2400)
    expect(b.locator('#image-full')).to_have_js_property('height', 1600)
    b.keyboard.press('Tab')
    b.keyboard.press('Tab')
    expect(view).to_be_focused()
    b.keyboard.press('ArrowRight')
    b.keyboard.press('ArrowDown')
    b.wait_for_function("""() => {
        const view = document.querySelector('#image-view');
        return view.scrollLeft > 0 && view.scrollTop > 0;
    }""")
    assert b.locator('#image-dialog').evaluate('e => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight')
    expect(b.locator('#image-close')).to_be_in_viewport()
    zoom.click()
    assert view.evaluate('e => e.scrollWidth === e.clientWidth && e.scrollHeight === e.clientHeight')
    zoom.click()
    view.evaluate('e => e.scrollTo(e.scrollWidth, e.scrollHeight)')
    b.keyboard.press('Escape')
    expect(b.locator('.image-open')).to_be_focused()
    b.click('.image-open')
    expect(zoom).to_have_text('实际像素')
    zoom.click()
    assert view.evaluate('e => !e.scrollLeft && !e.scrollTop')
    b.context.set_offline(True)
    a.once('dialog', lambda dialog: dialog.accept())
    a.locator('[data-recall]').last.click()
    expect(a.locator('.recalled')).to_contain_text('我撤回')
    expect(a.locator('#messages')).not_to_contain_text('temporary message')
    b.context.set_offline(False)
    expect(b.locator('.recalled')).to_contain_text('alice撤回')
    expect(b.locator('#image-dialog')).to_be_hidden()
    expect(b.locator('#image-dialog img[src]')).to_have_count(0)
    expect(b.locator('#image-name')).to_be_empty()
    b.set_viewport_size({'width':390, 'height':760})
    expect(b.locator('#draft')).not_to_be_visible()
    expect(b.locator('#messages')).not_to_contain_text('temporary message')
    print('direct recall, reconnect and draft quote cleanup OK', flush=True)
    test_timeline(a, b, send)
    test_search(a, b, send)
    for page in (a, b):
        page.click('#conversation-settings')
        expect(page.locator('#live-start')).to_be_hidden()
        page.check('#pref-pin')
        page.check('#pref-mute')
        page.check('#pref-private')
        page.click('#conversation-close')
        assert page.evaluate('document.body.scrollWidth <= innerWidth')
    expect(a.locator('#contacts li').first).to_contain_text('已隐藏预览')
    expect(a.locator('#contacts')).not_to_contain_text('online retry')
    b.click('#btn-back')
    b.wait_for_selector('#contacts', state='visible')
    a.context.set_offline(True)
    a.fill('#send-text','retry after offline')
    a.click('#send-btn')
    expect(a.locator('.failed')).to_be_visible()
    a.context.set_offline(False)

    expect(a.locator('.pending')).to_have_count(0)
    expect(b.locator('.badge')).to_have_text('1')
    expect(b.locator('.muted-count')).to_have_text('1')
    expect(b.locator('#contacts')).not_to_contain_text('retry after offline')
    print('direct, mobile, drafts, read, quote, search, retry OK',flush=True)
    # The unread count represents conversations. Hidden previews stay private in all filters.
    b.click('[data-filter=unread]')
    expect(b.locator('#unread-total')).to_have_text('1')
    expect(b.locator('#contacts li')).to_have_count(1)
    expect(b.locator('[data-thread=alice]')).to_contain_text('已隐藏预览')
    expect(b.locator('[data-thread=alice] time')).to_have_count(1)
    b.fill('#contact-filter', 'no_match')
    expect(b.locator('#contacts-empty')).to_contain_text('没有匹配')
    b.keyboard.press('Escape')
    b.keyboard.press('ArrowDown')
    expect(b.locator('[data-thread=alice]')).to_be_focused()
    b.keyboard.press('Enter')
    expect(b.locator('#peer-name')).to_have_text('alice')
    expect(b.locator('#contacts-empty')).to_have_text('暂无未读消息')
    b.fill('#send-text', 'filter draft')
    b.keyboard.press('Control+k')
    expect(b.locator('#contact-filter')).to_be_focused()
    expect(b.locator('[data-filter=all]')).to_have_attribute('aria-pressed', 'true')
    b.set_viewport_size({'width':320, 'height':580})
    b.click('[data-filter=drafts]')
    expect(b.locator('#contacts-empty')).to_have_text('暂无草稿')
    expect(b.locator('#contacts li')).to_have_count(0)
    assert b.locator('.thread-filters').evaluate('''el =>
        el.scrollWidth <= el.clientWidth && [...el.children].every(button =>
            button.offsetTop === el.firstElementChild.offsetTop)''')
    b.set_viewport_size({'width':390, 'height':760})
    b.click('[data-filter=all]')
    b.fill('#contact-filter', 'ALICE')
    b.keyboard.press('Enter')
    expect(b.locator('#send-text')).to_have_value('filter draft')
    b.fill('#send-text', '')
    b.click('#btn-back')
    b.fill('#contact-filter', '')
    b.click('[data-filter=groups]')
    expect(b.locator('#contacts-empty')).to_have_text('还没有群聊')
    a.click('#create-group')
    expect(a.locator('#muted-only')).to_be_hidden()
    a.fill('#group-title','Secret team')
    expect(a.locator('#member-count')).to_have_text('已选 1/24 人')
    a.click('#selected-only')
    expect(a.locator('#members [data-member]:visible')).to_have_count(1)
    expect(a.locator('#members input[value=alice]')).to_be_disabled()
    a.fill('#member-search', ' OB ')
    expect(a.locator('#member-results')).to_have_text('已选成员中没有匹配的账号')
    a.click('#selected-only')
    expect(a.locator('#members [data-member]:visible')).to_have_count(1)
    a.check('#members input[value=bob]')
    expect(a.locator('#member-count')).to_have_text('已选 2/24 人')
    a.fill('#member-search', '<b>.*</b>')
    expect(a.locator('#member-count')).to_have_text('已选 2/24 人')
    expect(a.locator('#member-results')).to_have_text('未找到匹配的账号')
    expect(a.locator('#members [data-member]:visible')).to_have_count(0)
    a.press('#member-search', 'Enter')
    expect(a.locator('#group-dialog')).to_be_visible()
    a.fill('#member-search', '')
    expect(a.locator('#members input[value=bob]')).to_be_checked()
    a.fill('#member-search', 'alice')
    a.click('#group-save')
    expect(a.locator('#peer-name')).to_have_text('Secret team')
    send(a, 'before joining')
    expect(a.locator('#contacts li').first).to_contain_text('bob')
    expect(a.locator('#contacts li').first).to_contain_text('置顶')
    expect(b.locator('#contacts li')).to_have_count(1)
    expect(b.locator('#contacts [data-thread=alice]')).to_have_count(0)
    b.click('[data-filter=all]')
    contact(b, 'Secret team')
    expect(b.locator('.bubble')).to_have_text('before joining')
    b.click('#group-edit')
    expect(b.locator('#selected-only')).to_be_hidden()
    expect(b.locator('#member-count')).to_have_text('共 2 人')
    b.fill('#member-search', 'carol')
    expect(b.locator('#member-results')).to_have_text('未找到匹配的账号')
    expect(b.locator('#members [data-member=carol]')).to_have_count(0)
    b.click('#group-cancel')
    print('unread filters, live group updates, mobile keyboard navigation and privacy OK', flush=True)
    b.locator('.meta').first.get_by_text('回复').click()
    b.fill('#send-text', 'keep my own reply')
    expect(b.locator('#draft-summary')).to_contain_text('before joining')
    test_invites(a, b, c)
    expect(c.locator('.bubble')).to_have_count(0)
    expect(b.locator('#draft')).to_be_hidden()
    expect(b.locator('#send-text')).to_have_value('keep my own reply')
    b.fill('#send-text', '')
    a.locator('.meta').first.get_by_text('回复').click()
    expect(a.locator('#toast')).to_contain_text('不能引用')
    expect(a.locator('#draft')).to_be_hidden()
    a.locator('.meta').first.get_by_text('回应').click()
    expect(a.locator('#toast')).to_contain_text('新成员无法查看')
    expect(a.locator('#reaction-dialog')).not_to_be_visible()
    a.context.set_offline(True)
    assert paste_image(a)
    expect(a.locator('#draft-summary')).to_have_text('secret-photo.png')
    a.fill('#send-text', 'new group message')
    a.click('#send-btn')
    expect(a.locator('.failed')).to_be_visible()
    a.context.set_offline(False)
    expect(a.locator('.pending')).to_have_count(0)
    downloads = []
    def track_photo(request):
        if '/api/files?message=' in request.url:
            downloads.append(request.url)
    b.on('request', track_photo)
    for page in [b,c]:
        expect(page.locator('.bubble').last).to_contain_text('new group message')
        page.get_by_text('查看图片',exact=False).first.click()
        expect(page.locator('.bubble img').first).to_have_js_property('naturalWidth', 1)
        page.locator('.image-open').press('Enter')
        expect(page.locator('#image-dialog')).to_be_visible()
        expect(page.locator('#image-full')).to_have_attribute('src', page.locator('.bubble img').get_attribute('src'))
        expect(page.locator('#image-name')).to_have_text('secret-photo.png')
        expect(page.locator('#image-close')).to_be_in_viewport()
        assert page.locator('#image-dialog').evaluate('e => e.scrollWidth <= e.clientWidth')
        page.keyboard.press('Escape')
        expect(page.locator('#image-dialog img[src]')).to_have_count(0)
        expect(page.locator('.image-open')).to_be_focused()
        page.click('.image-open')
        page.click('#image-close')
        expect(page.locator('#image-name')).to_be_empty()
    with b.expect_download() as photo:
        b.get_by_text('保存 · secret-photo.png').click()
    assert photo.value.path().read_bytes() == png and len(downloads) == 1
    b.remove_listener('request', track_photo)
    b.click('.image-open')
    b.evaluate('history.back()')
    expect(b.locator('#contacts')).to_be_visible()
    expect(b.locator('#image-dialog')).to_be_hidden()
    expect(b.locator('#image-dialog img[src]')).to_have_count(0)
    contact(b, 'Secret team')
    expect(a.locator('[data-sent]').last).to_have_text('2 人已读')
    expect(a.locator('[data-sent]').first).to_have_text('1 人已读')
    expect(c.locator('[data-sent]')).to_have_count(0)
    first_receipt = a.locator('[data-sent]').first.locator('button')
    first_receipt.press('Enter')
    expect(a.locator('.readers')).to_have_text('bob')
    first_receipt.click()
    expect(first_receipt).to_have_attribute('aria-expanded', 'false')
    expect(a.locator('.readers')).to_have_count(0)
    group_row = a.locator('#messages [data-message]').filter(has_text='new group message').first
    last_receipt = group_row.locator('[data-sent] button')
    messages = a.locator('#messages')
    messages.evaluate("list => list.style.maxHeight = '95px'")
    for action in ('hidden', 'android', 'search'):
        first_receipt.click()
        last_receipt.click()
        expect(a.locator('.readers')).to_have_text(['bob', 'bob、carol'])
        messages.evaluate('list => list.scrollTop = 12')
        if action == 'hidden':
            a.evaluate("""() => {
                Object.defineProperty(document, 'hidden', { configurable:true, value:true });
                document.dispatchEvent(new Event('visibilitychange'));
            }""")
        elif action == 'android':
            a.evaluate("window.dispatchEvent(new Event('qclb-background'))")
        else:
            a.click('#find')
            expect(a.locator('#query')).to_be_visible()
        expect(a.locator('.readers')).to_have_count(0)
        if action == 'search':
            a.click('#search-close')
        else:
            a.evaluate("""() => {
                delete document.hidden;
                document.dispatchEvent(new Event('visibilitychange'));
            }""")
        expect(messages).to_have_js_property('scrollTop', 12)
        expect(a.locator('.readers')).to_have_count(0)
        for control, count in ((first_receipt, 1), (last_receipt, 2)):
            expect(control).to_have_attribute('aria-expanded', 'false')
            expect(control).to_have_text(f'{count} 人已读')
    messages.evaluate("list => list.style.removeProperty('max-height')")
    last_receipt.click()
    expect(group_row.locator('.readers')).to_have_text('bob、carol')
    assert b.evaluate('document.body.scrollWidth <= innerWidth')
    c.locator('.meta').last.get_by_text('回复').click()
    expect(c.locator('#draft-summary')).to_contain_text('new group message')
    send(c,'reply to group')
    for member in (a, b):
        expect(member.locator('.bubble').last).to_contain_text('reply to group')
        expect(member.locator('.bubble').last.locator('blockquote')).to_have_text('alice：new group message')
        member.locator('.bubble').last.locator('blockquote button').click()
        expect(member.locator('.located .bubble')).to_contain_text('new group message')
        expect(member.locator('.located')).to_be_in_viewport()
        member.click('#jump-reply')
        expect(member.locator('.located .bubble')).to_contain_text('reply to group')
        expect(member.locator('#jump-reply')).to_be_hidden()
    react(a, '👍')
    react(b, '👍')
    expect(c.locator('.reactions button')).to_have_text('👍 2')
    c.locator('.reactions button').click()
    expect(c.locator('#reaction-people')).to_contain_text('alice')
    expect(c.locator('#reaction-people')).to_contain_text('bob')
    c.click('#reaction-close')
    assert b.evaluate('document.body.scrollWidth <= innerWidth')
    # Simulate a restart between encrypted upload and message commit.
    expired = []
    def expire_once(route):
        if route.request.method == 'POST' and not expired:
            expired.append(route.request.post_data_json['file'])
            route.fulfill(status=409, json={'code': 'UPLOAD_EXPIRED', 'error': 'expired'})
        else:
            route.continue_()
    b.route('**/api/messages', expire_once)
    b.route('**/api/files', lambda route: route.fulfill(status=503), times=1)
    b.set_input_files('#file', {'name':'secret-doc.txt','mimeType':'text/plain','buffer':b'file content test'*16000})
    b.click('#send-btn')
    test_download_timeout(a)
    test_cancel_download(a, timeout=True)
    test_cancel_download(a)
    with c.expect_download() as download:
        c.get_by_text('下载 · secret-doc.txt').click()
    assert download.value.path().read_bytes() == b'file content test'*16000
    size = c.viewport_size
    c.set_viewport_size({'width':320, 'height':568})
    c.click('#find')
    sender = c.locator('#search-sender')
    kind = c.locator('#search-kind')
    expect(kind).to_be_hidden()
    expect(sender).to_be_visible()
    sender.select_option('carol')
    expect(c.locator('#search-hits button span')).to_have_text('reply to group')
    c.fill('#query', 'new group')
    expect(c.locator('#search-hits mark')).to_have_text('new group')
    c.click('#search-files')
    expect(c.locator('#search-count')).to_have_text('0')
    kind.select_option('file')
    sender.select_option('alice')
    expect(c.locator('#search-count')).to_have_text('0')
    kind.select_option('image')
    expect(c.locator('#search-hits mark')).to_have_text('new group')
    sender.select_option('')
    expect(c.locator('#search-hits mark')).to_have_text('new group')
    kind.select_option('')
    c.fill('#query', '')
    expect(c.locator('#search-hits button span')).to_have_text(['secret-doc.txt', 'secret-photo.png'])
    expect(c.locator('#search-hits mark')).to_have_count(0)
    assert c.locator('#message-search').evaluate('e => e.scrollWidth <= e.clientWidth')
    c.click('#search-next')
    expect(c.locator('#search-count')).to_have_text('2 / 2')
    c.fill('#query', 'new group')
    expect(c.locator('#search-hits mark')).to_have_text('new group')
    kind.select_option('image')
    c.click('#search-files')
    expect(kind).to_be_hidden()
    expect(kind).to_have_value('')
    expect(c.locator('#search-hits mark')).to_have_count(2)  # includes quoted caption
    c.click('#search-files')
    c.fill('#query', 'reply to group')
    expect(c.locator('#search-hits')).to_have_text('没有匹配的附件')
    kind.select_option('file')
    c.fill('#query', '')
    expect(c.locator('#search-hits button span')).to_have_text('secret-doc.txt')
    sender.select_option('bob')
    c.fill('#query', 'DOC.TXT')
    expect(c.locator('#search-hits mark')).to_have_text('doc.txt')
    c.click('#search-hits button')
    expect(c.locator('#messages .located')).to_contain_text('保存 · secret-doc.txt')
    c.set_viewport_size(size)
    assert len(expired) == 1
    b.unroute('**/api/messages', expire_once)
    print('group, new member, encrypted image and file OK',flush=True)
    c.click('#find')
    expect(sender).to_have_value('')
    expect(c.locator('#search-files')).to_have_attribute('aria-pressed', 'false')
    c.click('#search-files')
    expect(kind).to_have_value('')
    downloads.clear()
    c.on('request', track_photo)
    kind.select_option('image')
    expect(c.locator('#search-hits button span')).to_have_text('secret-photo.png')
    kind.select_option('voice')
    expect(c.locator('#search-count')).to_have_text('0')
    test_voice(a, b, url)
    expect(c.locator('#search-hits button')).to_have_count(2)
    kind.select_option('')
    expect(c.locator('#search-hits button')).to_have_count(4)  # photo, document, two recordings
    expect(a.locator('[data-sent]').last).to_have_text('1 人已读')
    voice = a.locator('#messages li').filter(has_text='voice caption')
    c.click('#search-close')
    hold_download(c, c.get_by_text('解密收听 · 语音', exact=False))
    c.click('#find')
    c.click('#search-files')
    sender.select_option('alice')
    kind.select_option('voice')
    c.fill('#query', 'VOICE CAPTION')
    expect(c.locator('#search-hits mark')).to_have_text('voice caption')
    voice.locator('[data-sent] button').click()
    expect(voice.locator('.readers')).to_be_visible()
    a.once('dialog', lambda dialog: dialog.accept())
    a.locator('[data-recall]').last.click()
    for page in (a, b, c):
        expect(page.locator('.recalled')).to_have_count(1)
        expect(page.locator('#messages')).not_to_contain_text('voice caption')
        expect(page.locator('.bubble audio')).to_have_count(0)
        expect(page.locator('.voice-speeds')).to_have_count(0)
    expect(c.locator('#search-count')).to_have_text('0')
    expect(sender).to_have_value('alice')
    assert c.evaluate('heldSignal.aborted')
    expect(a.locator('.recalled .readers')).to_have_count(0)
    c.remove_listener('request', track_photo)
    assert not downloads
    c.click('#search-close')
    print('group recall and audio disposal OK', flush=True)
    test_upload(b, c)
    test_moderation(a, b, c, paste_image, drop_file)
    # Carol keeps the same conversation open while Alice changes membership.
    carol_receipt = c.locator('[data-sent]').first
    expect(carol_receipt).to_have_text('2 人已读')
    carol_receipt.locator('button').click()
    expect(c.locator('.readers')).to_have_text('alice、bob')
    c.locator('#messages').evaluate('e => e.scrollTop = e.scrollHeight')
    a.click('#group-edit')
    a.set_viewport_size({'width':320, 'height':600})
    a.click('#selected-only')
    a.uncheck('#members input[value=bob]')
    expect(a.locator('[data-member=bob]')).to_be_hidden()
    expect(a.locator('#member-count')).to_have_text('已选 2/24 人 · 待移除 1 人')
    assert a.locator('#group-dialog').evaluate('e => e.scrollWidth <= e.clientWidth')
    a.set_viewport_size({'width':1150, 'height':760})
    role = a.locator('[data-member=carol] .admin-role')
    role.click()
    a.fill('#member-search', 'alice')
    prompts = []

    def review_changes(dialog):
        prompts.append(dialog.message.splitlines())
        dialog.dismiss()

    a.once('dialog', review_changes)
    a.click('#group-save')
    assert prompts[0][:-2] == ['将移除 1 人：bob', '将授予管理员权限：carol', '将撤销管理员权限：bob']
    assert '不能再从服务器读取' in prompts[0][-2]
    expect(a.locator('#group-dialog')).to_be_visible()
    expect(a.locator('#group-save')).to_be_enabled()
    expect(a.locator('#member-search')).to_have_value('alice')
    expect(a.locator('#selected-only')).to_have_attribute('aria-pressed', 'true')
    expect(a.locator('#members input[value=bob]')).not_to_be_checked()
    expect(a.locator('#members input[value=carol]')).to_be_checked()
    expect(role).to_have_attribute('aria-pressed', 'true')
    a.fill('#member-search', '')
    role.click()
    a.once('dialog', lambda dialog: dialog.accept())
    a.click('#group-save')
    expect(b.locator('#contacts')).to_be_visible()
    expect(b.locator('#contacts')).not_to_contain_text('Secret team')
    expect(c.locator('.readers')).to_have_text('alice')
    send(a,'after removal')
    expect(c.locator('.bubble').last).to_have_text('after removal')
    expect(a.locator('[data-sent]').first).to_have_text('已发送')
    a.click('#group-edit')
    expect(a.locator('#selected-only')).to_have_attribute('aria-pressed', 'false')
    a.check('#members input[value=bob]')
    # Replacing one member leaves the count unchanged but still needs confirmation.
    a.uncheck('#members input[value=carol]')
    a.fill('#member-search', 'alice')
    a.once('dialog', review_changes)
    a.click('#group-save')
    assert prompts[1][:-2] == ['将移除 1 人：carol', '将添加 1 人：bob']
    a.fill('#member-search', '')
    a.check('#members input[value=carol]')
    a.fill('#member-search', 'alice')
    expect(a.locator('#member-count')).to_have_text('已选 3/24 人 · 待添加 1 人')
    a.click('#group-save')
    expect(a.locator('#peer-fp')).to_contain_text('3 位')
    contact(b, 'Secret team')
    expect(b.locator('.bubble')).to_have_count(0)
    b.click('#group-edit')
    expect(b.locator('#members button')).to_have_count(0)
    expect(b.locator('#group-policy')).to_be_empty()
    b.click('#group-cancel')
    # Bob originally received this message. His latest membership no longer
    # permits it, even though the sender still has the old copy.
    old = a.locator('#messages [data-message]').filter(has_text='new group message').first
    old.locator('.meta').get_by_text('回复').click()
    expect(a.locator('#toast')).to_contain_text('不能引用')
    expect(a.locator('#draft')).to_be_hidden()
    send(a, 'after rejoin')
    expect(b.locator('.bubble')).to_have_text('after rejoin')
    expect(a.locator('[data-sent]').last).to_have_text('2 人已读')
    expect(a.locator('[data-sent]').first).to_have_text('已发送')
    expect(old.locator('[data-sent]')).to_have_text('1 人已读')
    old.locator('[data-sent] button').click()
    expect(old.locator('.readers')).to_have_text('carol')
    expect(c.locator('.readers')).to_have_text('alice')
    print('group quote blocked across invitation and rejoin, shared history can still be quoted OK', flush=True)
    assert a.evaluate("localStorage.getItem('qclb.drafts.v1.alice')") is None
    a.click('#account-open')
    a.click('#storage-open')
    a.once('dialog', lambda dialog: dialog.accept())
    a.click('#draft-toggle')
    a.click('#storage-close')
    a.fill('#send-text', 'group draft before key change')
    expect(a.locator('#draft-state')).to_contain_text('已加密保存')
    contact(a, 'carol')
    a.set_input_files('#file', {'name':'draft-file.txt', 'mimeType':'text/plain', 'buffer':b'private file'})
    a.click('[data-filter=drafts]')
    expect(a.locator('[data-thread=carol] small')).to_have_text('草稿')
    expect(a.locator('#contacts')).to_contain_text('Secret team')
    a.fill('#contact-filter', 'carol')
    a.fill('#send-text', 'saved locally only')
    a.click('#account-open')
    a.click('#btn-logout')
    expect(a.locator('#auth-view')).to_be_visible()
    raw_drafts = a.evaluate("localStorage.getItem('qclb.drafts.v1.alice')")
    assert len(json.loads(raw_drafts)['rows']) == 2
    assert all(value not in raw_drafts for value in ('saved locally only', 'group draft', 'draft-file.txt'))
    # Another tab pins a newly discovered contact while this tab waits for the directory.
    a.evaluate("""() => {
        const known = JSON.parse(localStorage['qclb.known.alice']);
        delete known.bob;
        delete known.carol; // Ensure this sync must still save a different new pin.
        localStorage['qclb.known.alice'] = JSON.stringify(known);
    }""")
    other = a.context.new_page()
    other.goto(url)
    def update_pins(route):
        response = route.fetch()
        other.evaluate("""() => {
            const known = JSON.parse(localStorage['qclb.known.alice']);
            known.bob = 'previous fingerprint';
            known['retained.test'] = known.alice;
            localStorage['qclb.known.alice'] = JSON.stringify(known);
        }""")
        route.fulfill(response=response)
    a.route('**/api/users', update_pins, times=1)
    a.fill('#f-username','  ALicE  ')
    a.fill('#f-password',password)
    with a.expect_response('**/api/users') as directory:
        a.click('#auth-submit')
    assert directory.value.ok
    expect(a.locator('#connection')).to_contain_text('已连接')
    other.close()
    assert a.evaluate("""() => {
        const known = JSON.parse(localStorage['qclb.known.alice']);
        return !!known.carol && known.bob === 'previous fingerprint' && known['retained.test'] === known.alice;
    }""")
    expect(a.locator('[data-filter=all]')).to_have_attribute('aria-pressed', 'true')
    expect(a.locator('#contact-filter')).to_have_value('')
    contact(a,'Secret team')
    expect(a.locator('.bubble').last).to_have_text('after rejoin')
    expect(a.locator('.reactions button')).to_have_text('👍 2')
    expect(a.locator('#contacts li').first).to_contain_text('已隐藏预览')
    expect(a.locator('#contacts li').first).to_contain_text('静音')
    expect(a.locator('#send-text')).to_have_value('')
    contact(a, 'carol')
    expect(a.locator('#send-text')).to_have_value('saved locally only')
    expect(a.locator('#draft')).to_be_hidden()
    a.fill('#send-text', '')
    assert a.evaluate("JSON.parse(localStorage['qclb.drafts.v1.alice']).rows.length") == 0
    # Another tab can disable and re-enable saving while this dialog stays open.
    a.fill('#send-text', 'keep this text in memory')
    expect(a.locator('#draft-state')).to_contain_text('已加密保存')
    a.click('#account-open')
    a.click('#storage-open')
    other = a.context.new_page()
    other.goto(url)
    other.evaluate("""() => {
        localStorage.setItem('qclb.drafts.v1.carol', '{"epoch":"test","rows":[]}');
        localStorage.removeItem('qclb.drafts.v1.carol');
    }""")
    expect(a.locator('#draft-state')).to_contain_text('已加密保存')
    other.evaluate("localStorage.removeItem('qclb.drafts.v1.alice')")
    expect(a.locator('#draft-toggle')).to_have_text('开启草稿')
    expect(a.locator('#draft-state')).to_be_empty()
    expect(a.locator('#send-text')).to_have_value('keep this text in memory')
    other.evaluate("""localStorage.setItem('qclb.drafts.v1.alice', '{"epoch":"new","rows":[]}')""")
    expect(a.locator('#draft-toggle')).to_have_text('清除并停用草稿')
    other.close()
    a.click('#storage-close')
    contact(a, 'Secret team')
    contact(a, 'carol')
    expect(a.locator('#send-text')).to_have_value('keep this text in memory')
    expect(a.locator('#draft-state')).to_be_empty()
    assert a.evaluate("JSON.parse(localStorage['qclb.drafts.v1.alice']).rows.length") == 0
    a.fill('#send-text', '')
    a.click('#account-open')
    a.click('#storage-open')
    a.once('dialog', lambda dialog: dialog.accept())
    a.click('#draft-toggle')
    a.click('#storage-close')
    assert a.evaluate("localStorage.getItem('qclb.drafts.v1.alice')") is None
    contact(a, 'Secret team')
    print('opt-in encrypted draft restore, key binding and clear OK', flush=True)
    expect(a.locator('[data-sent]').first).to_have_text('已发送')
    expect(a.locator('.badge')).to_have_count(0)
    expect(a.locator('#send-btn')).to_be_disabled()
    expect(a.locator('#verify')).to_be_hidden()
    assert drop_file(a) == [True, True]
    expect(a.locator('#draft')).to_be_hidden()
    contact(a, 'bob')
    expect(a.locator('#key-warn')).to_contain_text('对方公钥已变更')
    expect(a.locator('#send-btn')).to_be_disabled()
    b.click('#btn-back')
    contact(b, 'alice')
    a.click('#verify')
    b.click('#verify')
    scan(a, b)
    expect(a.locator('#verify-accept')).to_be_visible()
    expect(a.locator('#send-btn')).to_be_disabled()
    scan(a, a)
    expect(a.locator('#verify-status')).to_contain_text('核验不通过')
    expect(a.locator('#verify-accept')).to_be_hidden()
    for reopen in (False, True):
        # Hold the real peer image and await the entire first scan after releasing it.
        a.locator('#verify-file').evaluate('''input => {
            const decode = window.createImageBitmap;
            const scan = input.onchange;
            input.onchange = event => {
                input.onchange = scan;
                window.firstScan = scan.call(input, event);
            };
            window.createImageBitmap = async file => {
                window.createImageBitmap = decode;
                const bitmap = await decode.call(window, file);
                await new Promise(resolve => { window.releaseScan = resolve; });
                return bitmap;
            };
        }''')
        scan(a, b)
        a.wait_for_function('() => !!window.releaseScan')
        expect(a.locator('#verify-status')).to_have_text('正在本机识别…')
        expect(a.locator('#verify-accept')).to_be_hidden()
        if reopen:
            a.click('#verify-close')
            a.click('#verify')
        scan(a, a)
        expect(a.locator('#verify-status')).to_contain_text('核验不通过')
        a.evaluate('''async () => {
            window.releaseScan();
            await window.firstScan;
            delete window.releaseScan;
            delete window.firstScan;
        }''')
        expect(a.locator('#verify-status')).to_contain_text('核验不通过')
        expect(a.locator('#verify-accept')).to_be_hidden()
        expect(a.locator('#send-btn')).to_be_disabled()
    scan(a, b)
    expect(a.locator('#verify-accept')).to_be_visible()
    expect(a.locator('#send-btn')).to_be_disabled()
    fail_next_write(a, 'qclb.known.alice')
    a.click('#verify-accept')
    expect(a.locator('#toast')).to_contain_text('未保存指纹')
    expect(a.locator('#send-btn')).to_be_disabled()
    assert a.evaluate("JSON.parse(localStorage['qclb.known.alice']).bob === 'previous fingerprint'")
    a.click('#verify')
    scan(a, b)
    # A separate contact saved during the scan must survive explicit confirmation.
    a.evaluate("""() => {
        const known = JSON.parse(localStorage['qclb.known.alice']);
        known['later.test'] = known.carol;
        localStorage['qclb.known.alice'] = JSON.stringify(known);
    }""")
    a.click('#verify-accept')
    b.click('#verify-close')
    expect(a.locator('#send-btn')).to_be_enabled()
    assert a.evaluate("fp => JSON.parse(localStorage['qclb.known.alice']).bob === fp", b.locator('#me-fp').inner_text())
    assert a.evaluate("""() => {
        const known = JSON.parse(localStorage['qclb.known.alice']);
        return !!known.carol && known['later.test'] === known.carol;
    }""")
    contact(a, 'Secret team')
    expect(a.locator('#send-btn')).to_be_enabled()
    print('QR explicit key confirmation OK')
    check_shell(a)
    assert a.evaluate("localStorage.getItem('qclb.cache.v1.alice')") is None
    a.click('#account-open')
    a.click('#storage-open')
    a.once('dialog', lambda dialog: dialog.accept())
    a.click('#cache-toggle')
    a.click('#storage-close')
    with a.expect_download() as backup:
        a.click('#account-open')
        a.click('#btn-export')
    original = backup.value.path().read_bytes()
    for _ in range(60):
        raw = a.evaluate("localStorage.getItem('qclb.cache.v1.alice')")
        if raw:
            break
        a.wait_for_timeout(100)
    assert raw and 'private text' not in raw and 'after rejoin' not in raw
    hold_download(a, a.get_by_text('下载 · secret-doc.txt', exact=True))
    a.click('#account-open')
    a.click('#btn-logout')
    assert a.evaluate('heldSignal.aborted')
    a.context.set_offline(True)
    a.reload(wait_until='domcontentloaded')
    a.fill('#f-username', 'alice')
    a.fill('#f-password', password)
    a.click('#offline-read')
    expect(a.locator('#offline-list')).to_contain_text('private text')
    expect(a.locator('#offline-list')).not_to_contain_text('after rejoin')
    a.once('dialog', lambda dialog: dialog.accept())
    a.click('#offline-clear')
    assert a.evaluate("localStorage.getItem('qclb.cache.v1.alice')") is None
    expect(a.locator('#offline-list')).to_be_empty()
    a.context.set_offline(False)
    wrong = json.loads(original)
    wrong['pub'] = b.evaluate("JSON.parse(localStorage['qclb.identity.bob']).pub")
    def restore(data):
        a.set_input_files('#f-import', {'name':'key.json', 'mimeType':'application/json', 'buffer':data})
        expect(a.locator('#cancel-import')).to_be_visible()
        a.fill('#f-password', password)
        a.click('#auth-submit')
    restore(json.dumps(wrong).encode())
    expect(a.locator('#auth-msg')).to_contain_text('公钥与私钥不匹配')
    assert a.evaluate("localStorage['qclb.identity.alice']").encode() == original
    a.click('#cancel-import')
    a.evaluate("localStorage.removeItem('qclb.identity.alice')")
    restore(original)
    expect(a.locator('#connection')).to_contain_text('已连接')
    contact(a, 'bob')
    expect(a.locator('.bubble').first).to_contain_text('private text')
    a.click('#account-open')
    a.click('#storage-open')
    for _ in range(2):
        a.once('dialog', lambda dialog: dialog.accept())
        a.click('#cache-toggle')
    a.click('#storage-close')
    assert a.evaluate("localStorage.getItem('qclb.cache.v1.alice')") is None
    print('offline cache, clear, backup validation and restore OK')
    # Independent cookie/storage contexts for two devices of the same user.
    second = browser.new_context(viewport={'width': 360, 'height': 740},
                                 user_agent='Mozilla/5.0 (Android 14) Chrome/140.0')
    mobile = second.new_page()
    mobile.set_default_timeout(12000)
    mobile.on('pageerror', lambda e: errors.append(str(e)))
    mobile.goto(url)
    # Transfer to the empty device through the actual one-time QR, without changing keys.
    a.click('#account-open')
    a.click('#devices-open')
    a.click('#link-open')
    a.fill('#link-password', 'wrong-password')
    a.click('#link-create')
    expect(a.locator('#link-status')).to_contain_text('解锁失败')
    expect(a.locator('#link-code')).to_be_hidden()
    a.fill('#link-password', password)
    a.click('#link-create')
    expect(a.locator('#link-code')).to_be_visible()
    # Advance wall time within one JS task so no interval can mask a missed resume.
    assert a.evaluate('''() => {
        const now = Date.now;
        try {
            Date.now = () => now() + 3600000;
            document.dispatchEvent(new Event('visibilitychange'));
            const code = document.getElementById('link-code');
            return code.hidden && code.width === 0 &&
                document.getElementById('link-status').textContent.includes('已过期');
        } finally {
            Date.now = now;
        }
    }''')
    def scan_link():
        a.fill('#link-password', password)
        a.click('#link-create')
        expect(a.locator('#link-code')).to_be_visible()
        code_image = a.locator('#link-code').screenshot()
        mobile.set_input_files('#link-file', {'name':'link.png','mimeType':'image/png','buffer':code_image})
        expect(mobile.locator('#import-status')).to_contain_text('即将关联 alice')
        expect(mobile.locator('#f-username')).to_have_value('alice')

    # After receiving the link, failure of either write must leave the
    # previous pins in place and no partially installed identity.
    previous_pins = json.dumps({'old.contact':a.locator('#me-fp').inner_text()})
    mobile.evaluate("raw => localStorage['qclb.known.alice'] = raw", previous_pins)
    for key in ('qclb.known.alice', 'qclb.identity.alice'):
        scan_link()
        fail_next_write(mobile, key)
        mobile.fill('#f-password', password)
        with mobile.expect_response('**/api/logout') as ended:
            mobile.click('#auth-submit')
        assert ended.value.ok
        expect(mobile.locator('#auth-msg')).to_contain_text('重新生成关联码')
        expect(a.locator('#link-code')).to_be_hidden()
        assert mobile.evaluate("""raw => localStorage['qclb.known.alice'] === raw &&
            localStorage.getItem('qclb.identity.alice') === null""", previous_pins)

    scan_link()
    mobile.fill('#f-password', 'wrong-password')
    mobile.click('#auth-submit')
    expect(mobile.locator('#auth-msg')).to_contain_text('用户名或口令错误')
    expect(mobile.locator('#cancel-import')).to_be_visible()
    # A damaged local trust record must not consume the one-time link or
    # install the transferred identity before the user can retry.
    received = []
    mobile.on('request', lambda req: received.append(1) if req.url.endswith('/api/links/receive') else None)
    mobile.evaluate("localStorage['qclb.known.alice'] = '['")
    mobile.fill('#f-password', password)
    with mobile.expect_response('**/api/logout') as ended:
        mobile.click('#auth-submit')
    assert ended.value.ok and not received
    expect(mobile.locator('#auth-msg')).to_contain_text('联系人指纹记录')
    expect(mobile.locator('#cancel-import')).to_be_visible()
    expect(a.locator('#link-code')).to_be_visible()
    assert mobile.evaluate("""localStorage['qclb.known.alice'] === '[' &&
        localStorage.getItem('qclb.identity.alice') === null""")
    mobile.evaluate("raw => localStorage['qclb.known.alice'] = raw", previous_pins)
    mobile.fill('#f-password', password)
    mobile.click('#auth-submit')
    expect(mobile.locator('#connection')).to_contain_text('已连接')
    assert len(received) == 1
    assert mobile.evaluate("""raw => JSON.parse(localStorage['qclb.known.alice'])['old.contact'] ===
        JSON.parse(raw)['old.contact']""", previous_pins)
    expect(a.locator('#link-status')).to_contain_text('已使用或失效')
    expect(a.locator('#link-code')).to_be_hidden()
    a.click('#link-close')
    a.click('#devices-close')
    expect(mobile.locator('#me-fp')).to_have_text(a.locator('#me-fp').inner_text())
    expect(mobile.locator('#backup-warn')).to_be_visible()
    assert mobile.evaluate("!localStorage.getItem('qclb.cache.v1.alice')")
    contact(mobile, 'Secret team')
    expect(mobile.locator('.bubble').last).to_have_text('after rejoin')
    mobile.click('#btn-back')
    contact(mobile, 'bob')
    mobile.click('#conversation-settings')
    expect(mobile.locator('#pref-private')).not_to_be_checked()
    mobile.click('#conversation-close')
    expect(mobile.locator('.bubble').first).to_have_text('private text')
    expect(mobile.locator('.recalled')).to_contain_text('我撤回')
    expect(mobile.locator('#messages')).not_to_contain_text('temporary message')
    send(mobile, 'from my second login')
    contact(a, 'bob')
    expect(a.locator('.mine .bubble').last).to_have_text('from my second login')
    mobile.click('#btn-back')
    contact(mobile, 'Secret team')
    mobile.get_by_text('查看图片 · secret-photo.png').click()
    mobile.click('.image-open')
    expect(mobile.locator('#image-dialog')).to_be_visible()
    a.click('#account-open')
    a.click('#devices-open')
    expect(a.locator('.device-current')).to_have_count(1)
    a.locator('#devices-list li').filter(has_text='Android').get_by_role('button', name='退出').click()
    a.fill('#revoke-password', 'wrong-account-password')
    a.click('#revoke-submit')
    expect(a.locator('#devices-status')).to_contain_text('口令验证失败')
    expect(a.locator('#revoke-password')).to_have_value('')
    expect(mobile.locator('#chat-view')).to_be_visible()
    a.fill('#revoke-password', password)
    a.click('#revoke-submit')
    expect(a.locator('#devices-status')).to_contain_text('已退出 1 个会话')
    expect(mobile.locator('#auth-view')).to_be_visible()
    expect(mobile.locator('#messages')).to_be_empty()
    expect(mobile.locator('#image-dialog')).to_be_hidden()
    expect(mobile.locator('#image-dialog img[src]')).to_have_count(0)
    expect(a.locator('#devices-list')).not_to_contain_text('Android')
    a.click('#devices-close')
    send(a, 'still signed in')
    second.close()
    print('two sessions, own messages and remote sign-out OK')
    test_leave(a, b, c)
    assert not errors, errors
    for f in Path(data).rglob('*'):
        if f.is_file():
            raw = f.read_bytes()
            for needle in [b'private text', b'Secret team', b'after removal', b'secret-doc', b'file content test',
                           b'voice caption', b'preserved while muted', b'unsent draft', b'literal [.*]', png]:
                assert needle not in raw
            # Check the short UTF-8 emoji in JSON. Four bytes can occur by chance in large binary uploads.
            if f.name == 'db.json':
                assert all(symbol.encode() not in raw for symbol in ('👍', '🎉', '表情回应'))
    print('removal, re-login, encrypted storage OK')


def test_registration_retry(browser, url):
    # A confirmed registration must not be repeated if only auto-login failed.
    page = browser.new_page(viewport={'width':360, 'height':740}, service_workers='block')
    page.route('**/api/config', lambda route: route.fulfill(json={'inviteRequired':True}))
    page.route('**/api/login', lambda route: route.abort(), times=1)
    attempts = []
    page.on('request', lambda req: attempts.append(req.url.rsplit('/', 1)[-1])
            if req.url.endswith(('/api/register', '/api/login')) else None)
    page.goto(url)
    page.click('#tab-register')
    page.fill('#f-username', ' Retry.Login ')
    page.fill('#f-password', password)
    page.fill('#f-password2', password)
    page.fill('#f-invite', 'test-only')
    page.click('#auth-submit')
    expect(page.locator('#auth-msg')).to_contain_text('注册成功')
    expect(page.locator('#auth-msg')).to_contain_text('重试登录')
    expect(page.locator('#tab-login')).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('#f-username')).to_have_value('retry.login')
    expect(page.locator('#f-password2')).to_have_value('')
    expect(page.locator('#f-invite')).to_have_value('')
    expect(page.locator('#auth-submit')).to_be_enabled()
    expect(page.locator('#auth-submit')).to_be_focused()
    page.keyboard.press('Enter')
    expect(page.locator('#connection')).to_contain_text('已连接')
    assert attempts == ['register', 'login', 'login']
    # The legacy config above omits groupModeration.
    page.click('#create-group')
    expect(page.locator('#leaders-only')).to_be_hidden()
    page.close()


@contextmanager
def local_server(data):
    env = dict((k, v) for k, v in os.environ.items() if not k.upper().startswith('QCLB_'))
    env.update(QCLB_DATA_DIR=data, QCLB_EXPERIMENTAL_MLS='0', QCLB_INVITE='', PORT='0', HOST='127.0.0.1')
    server = subprocess.Popen(['node','server.js'],cwd=root,env=env,stdout=subprocess.PIPE)
    try:
        match = re.search(rb'listening on (http://127\.0\.0\.1:\d+) ', server.stdout.readline())
        assert match, 'Local test server failed to start'
        yield match[1].decode()
    finally:
        server.terminate()
        server.wait()


with sync_playwright() as pw:
    # CI installs the matching Playwright browser. Use system Chromium only for local runs.
    binary = os.getenv('QCLB_TEST_CHROMIUM') or (None if os.getenv('CI') else shutil.which('chromium'))
    # Use the full headless browser on both paths. The standalone headless shell
    # does not have the same permission and fake capture behavior.
    browser = pw.chromium.launch(executable_path=binary, channel=None if binary else 'chromium',
                                 args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
    print(f'Chromium {browser.version}', flush=True)
    try:
        with tempfile.TemporaryDirectory() as data, local_server(data) as url:
            run(browser, url, data)
        # Recovery retries need their own login budget. Keep normal server limits in both suites.
        with tempfile.TemporaryDirectory() as data, local_server(data) as url:
            test_recovery(browser, url, password)
            test_registration_retry(browser, url)
    except Exception as exc:
        if os.getenv('GITHUB_ACTIONS'):
            frames = traceback.extract_tb(exc.__traceback__)
            line = next(frame.lineno for frame in reversed(frames) if frame.filename == __file__)
            # Keep Actions annotations useful without publishing page contents or tokens.
            print(f'::error file=test/browser.py,line={line}::{type(exc).__name__} during browser regression')
        raise
    finally:
        browser.close()
