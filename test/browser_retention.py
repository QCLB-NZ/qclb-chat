"""Synchronize a real retention sweep into two active browser sessions."""
import base64
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
password = 'retention-test-only'
png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')


def run(browser, base, data, tick):
    errors = []

    def register(name):
        page = browser.new_context().new_page()
        page.set_default_timeout(12000)
        page.on('pageerror', lambda err: errors.append(err.name))
        page.goto(base)
        page.evaluate('navigator.serviceWorker.ready')
        page.click('#tab-register')
        page.fill('#f-username', name)
        page.fill('#f-password', password)
        page.fill('#f-password2', password)
        page.click('#auth-submit')
        expect(page.locator('#connection')).to_contain_text('已连接')
        return page

    a, b = register('alice'), register('bob')

    def send(text, image=None):
        if image:
            a.set_input_files('#file', {'name':image, 'mimeType':'image/png', 'buffer':png})
        a.fill('#send-text', text)
        a.click('#send-btn')
        expect(a.locator('.mine .bubble').last).to_contain_text(text)
        expect(a.locator('#queue')).to_be_empty()

    b.click('#account-open')
    b.click('#storage-open')
    b.once('dialog', lambda d: d.accept())
    b.click('#cache-toggle')
    b.click('#storage-close')
    a.click('#create-group')
    a.fill('#group-title', 'Archive')
    a.check('#members input[value=bob]')
    a.click('#group-save')
    expect(a.locator('#peer-name')).to_have_text('Archive')
    group = b.locator('[data-thread^="g:"]')
    group.click()
    half_day = 43200000
    # Bob's only message will expire while Alice's matching image stays available.
    b.set_input_files('#file', {'name':'bob.png', 'mimeType':'image/png', 'buffer':png})
    b.fill('#send-text', 'shared caption')
    b.click('#send-btn')
    expect(a.locator('.bubble')).to_contain_text('shared caption')
    tick('advance', half_day)
    send('shared caption', 'alice.png')
    downloads = []

    def track_download(request):
        if '/api/files?message=' in request.url:
            downloads.append(request.url)

    a.on('request', track_download)
    a.click('#find')
    a.click('#search-files')
    kind = a.locator('#search-kind')
    sender = a.locator('#search-sender')
    kind.select_option('image')
    expect(a.locator('#search-hits button span')).to_have_text(['alice.png', 'bob.png'])
    sender.select_option('bob')
    expect(a.locator('#search-hits [aria-current] span')).to_have_text('bob.png')
    a.fill('#query', 'shared')
    expect(a.locator('#search-hits [aria-current] mark')).to_have_text('shared')
    tick('sweep', half_day + 1)
    expect(a.locator('#search-count')).to_have_text('0')
    expect(a.locator('#search-hits')).to_have_text('没有匹配的附件')
    expect(a.locator('#search-hits button')).to_have_count(0)
    expect(sender).to_have_value('bob')
    expect(kind).to_have_value('image')
    expect(a.locator('#query')).to_have_value('shared')
    sender.select_option('')
    expect(a.locator('#search-hits button small')).to_contain_text('alice')
    a.click('#search-close')
    a.remove_listener('request', track_download)
    assert not downloads, downloads
    tick('sweep', half_day)
    expect(a.locator('.bubble')).to_have_count(0)
    send('expired group')
    expect(group).to_contain_text('expired group')
    a.click('[data-thread=bob]')
    b.click('[data-thread=alice]')
    send('expired direct')
    send('expired image', 'old.png')
    b.get_by_text('查看图片 · old.png').click()
    expect(b.locator('.bubble img')).to_have_js_property('naturalWidth', 1)
    old_url = b.locator('.bubble img').get_attribute('src')

    def can_preview(url):
        return b.evaluate('''url => new Promise(resolve => {
            const preview = new Image();
            preview.onload = () => resolve(true);
            preview.onerror = () => resolve(false);
            preview.src = url;
        })''', url)

    assert can_preview(old_url)
    tick('advance', half_day)
    a.locator('.meta').first.get_by_text('回复').click()
    send('surviving image', 'new.png')
    expect(b.locator('blockquote button')).to_contain_text('expired direct')
    b.get_by_text('查看图片 · new.png').click()
    images = b.locator('.bubble img')
    expect(images).to_have_count(2)
    expect(images.last).to_have_js_property('naturalWidth', 1)
    new_url = images.last.get_attribute('src')
    tick('sweep', half_day)
    assert len(json.loads((data / 'db.json').read_text())['messages']) == 4
    # The first quote is already in a transfer. A newer draft independently
    # quotes the same message and must not be overwritten when it expires.
    held = []

    def hold_part(route):
        if route.request.method == 'PUT':
            held.append(route)
        else:
            route.continue_()

    b.route('**/api/files/upload*', hold_part)
    b.locator('.meta').first.get_by_text('回复').click()
    b.set_input_files('#file', {'name':'pending.bin', 'mimeType':'application/octet-stream', 'buffer':bytes(530000)})
    b.fill('#send-text', 'recover this older caption')
    with b.expect_request(lambda req: req.method == 'PUT' and '/api/files/upload?' in req.url):
        b.click('#send-btn')
    expect(b.locator('.pending progress')).to_be_visible()
    b.locator('.meta').first.get_by_text('回复').click()
    b.fill('#send-text', 'keep this draft')
    expect(b.locator('#draft-summary')).to_contain_text('expired direct')
    b.locator('blockquote button').click()
    expect(b.locator('#jump-reply')).to_be_visible()
    b.click('#find')
    b.fill('#query', 'expired')
    expect(b.locator('#search-hits mark')).to_have_count(3)
    a.locator('.meta').first.get_by_text('回应').click()
    expect(a.locator('#reaction-dialog')).to_be_visible()
    key = 'qclb.cache.v1.bob'
    b.wait_for_function('k => !!localStorage.getItem(k)', arg=key)
    old_cache = b.evaluate('key => localStorage.getItem(key)', key)
    with b.expect_response(lambda r: r.request.method == 'DELETE' and '/api/files/upload?' in r.url) as cancel:
        tick('sweep', 1)
    assert cancel.value.ok
    held.pop().abort()
    expect(b.locator('#queue')).to_be_empty()
    assert not list((data / 'upload-progress').glob('*.json'))
    expect(a.locator('#reaction-dialog')).to_be_hidden()
    expect(a.locator('#messages')).not_to_contain_text('expired')
    expect(group).not_to_contain_text('expired group')
    expect(b.locator('#search-count')).to_have_text('0')
    expect(b.locator('#search-hits')).not_to_contain_text('expired')
    b.click('#search-close')
    expect(b.locator('#jump-reply')).to_be_hidden()
    expect(b.locator('#draft')).to_be_hidden()
    expect(b.locator('#send-text')).to_have_value('keep this draft')
    # Only the caption is recoverable; never silently attach the old file.
    expect(b.locator('#recover-reply')).to_be_disabled(timeout=3000)
    expect(b.locator('#recovered-replies')).not_to_contain_text('recover this older caption')
    b.fill('#send-text', '')
    expect(b.locator('#recovered-count')).to_contain_text('仅取回说明')
    b.click('#recover-reply')
    expect(b.locator('#send-text')).to_have_value('recover this older caption')
    expect(b.locator('#draft-summary')).to_be_empty()
    expect(b.locator('#recovered-replies')).to_be_hidden()
    b.fill('#send-text', '')
    expect(b.locator('#messages')).not_to_contain_text('expired')
    expect(b.locator('.bubble')).to_have_count(1)
    expect(b.locator('blockquote')).to_have_text('原消息不可用')
    expect(b.locator('blockquote button')).to_have_count(0)
    expect(images).to_have_attribute('src', new_url)
    expect(images).to_have_js_property('naturalWidth', 1)
    assert can_preview(new_url) and not can_preview(old_url)
    assert len(list((data / 'attachments').iterdir())) == 1
    b.wait_for_function('([k, old]) => !!localStorage[k] && localStorage[k] !== old', arg=[key, old_cache])
    b.click('#account-open')
    b.click('#btn-logout')
    b.context.set_offline(True)
    b.reload(wait_until='domcontentloaded')
    b.fill('#f-username', 'bob')
    b.fill('#f-password', password)
    b.click('#offline-read')
    expect(b.locator('#offline-list')).to_contain_text('surviving image')
    expect(b.locator('#offline-list')).not_to_contain_text('expired')
    a.get_by_text('查看图片 · new.png').click()
    a.click('.image-open')
    expect(a.locator('#image-dialog')).to_be_visible()
    a.click('#image-zoom')
    expect(a.locator('#image-zoom')).to_have_text('适应屏幕')
    tick('sweep', half_day)
    expect(a.locator('#image-dialog')).to_be_hidden()
    expect(a.locator('#image-dialog img[src]')).to_have_count(0)
    expect(a.locator('#image-name')).to_be_empty()
    expect(a.locator('#image-zoom')).to_have_text('实际像素')
    send('same quote')
    original = a.locator('.mine .bubble').last.locator('..')
    first_id = original.get_attribute('data-message')
    original.get_by_text('回复', exact=True).click()
    send('a linked reply')
    send('same quote')
    a.locator('blockquote button').last.click()
    expect(a.locator('#jump-reply')).to_be_visible()
    a.click('[data-thread^="g:"]')
    expect(a.locator('#jump-reply')).to_be_hidden()
    a.click('[data-thread=bob]')
    expect(a.locator('#jump-reply')).to_be_hidden()
    a.locator('blockquote button').last.click()
    expect(a.locator('.located')).to_have_attribute('data-message', first_id)
    a.once('dialog', lambda d: d.accept())
    a.locator('.located [data-recall]').click()
    expect(a.locator('blockquote').last).to_have_text('原消息不可用')
    expect(a.locator('.bubble').last).to_have_text('same quote')
    expect(a.locator('#jump-reply')).to_be_hidden()
    a.locator('.meta').last.get_by_text('回复').click()
    send('recall this reply')
    a.locator('blockquote button').last.click()
    expect(a.locator('#jump-reply')).to_be_visible()
    a.once('dialog', lambda d: d.accept())
    a.locator('[data-recall]').last.click()
    expect(a.locator('#jump-reply')).to_be_hidden()
    expect(a.locator('.recalled').last).to_contain_text('我撤回')
    # A second tab has verified a newer roster while this tab still sees v1.
    old_group = a.locator('[data-thread^="g:"]').get_attribute('data-thread')
    a.locator(f'[data-thread="{old_group}"]').click()
    a.route('**/api/messages', lambda route: route.fulfill(status=400, json={'error':'retry later'}))
    a.fill('#send-text', 'pending group message')
    a.click('#send-btn')
    retry = a.locator('#queue').get_by_text('重试', exact=True)
    expect(retry).to_be_enabled()
    a.unroute('**/api/messages')
    # Stall both the active PUT and the next sync: a storage notification
    # alone must stop sending ciphertext for the old membership.
    a.route('**/api/files/upload*', hold_part)
    a.set_input_files('#file', {'name':'roster.bin', 'mimeType':'application/octet-stream', 'buffer':bytes(530000)})
    a.fill('#send-text', 'keep group caption')
    with a.expect_request(lambda req: req.method == 'PUT' and '/api/files/upload?' in req.url):
        a.click('#send-btn')
    polls = []
    a.route('**/api/messages?*', lambda route: polls.append(route))
    a.click('#group-edit')
    expect(a.locator('#group-dialog')).to_be_visible()
    key = 'qclb.group-ver.v1.alice'
    other = a.context.new_page()
    other.goto(base)
    other.evaluate("""([key, group]) => {
        const versions = JSON.parse(localStorage.getItem(key));
        if (versions[group] !== 1) throw Error('missing first group version');
        versions[group] = 2;
        localStorage.setItem(key, JSON.stringify(versions));
    }""", [key, old_group])
    other.close()
    # Disable both entry points before any unrelated sync forces a refresh.
    expect(a.locator('#send-btn')).to_be_disabled(timeout=3000)
    expect(a.locator('#group-dialog')).to_be_hidden(timeout=3000)
    expect(a.locator('#group-edit')).to_be_disabled()
    expect(a.locator('#queue')).not_to_contain_text('roster.bin', timeout=3000)
    expect(a.locator('#send-text')).to_have_value('keep group caption')
    expect(a.locator('#draft-summary')).to_contain_text('roster.bin')
    held.pop().abort()
    a.unroute('**/api/messages?*')
    for route in polls:
        route.continue_()
    expect(retry).to_be_disabled()
    expect(a.locator('#queue')).to_contain_text('pending group message')
    expect(a.locator('#queue').get_by_text('放弃', exact=True)).to_be_enabled()
    # Publishing an unrelated group forces a sync and a new version write.
    a.click('#create-group')
    a.fill('#group-title', 'Second team')
    a.check('#members input[value=bob]')
    a.click('#group-save')
    expect(a.locator('#peer-name')).to_have_text('Second team')
    expect(a.locator('#group-edit')).to_be_enabled()
    versions = a.evaluate('key => JSON.parse(localStorage.getItem(key))', key)
    assert versions[old_group] == 2 and sorted(versions.values()) == [1, 2], versions

    # The recipient has no active groups. A newer verified version can be
    # recorded by another tab after the invitation has already been opened.
    second = next(name for name in versions if name != old_group)
    c = register('carol')
    expect(a.locator('[data-thread=carol]')).to_be_visible()
    a.click('#group-edit')
    a.once('dialog', lambda d: d.accept())
    a.click('[data-member=carol] .invite-action')
    expect(a.locator('[data-member=carol] .invite-action')).to_have_text('已邀请')
    a.click('#group-cancel')
    c.click('#invites-open')
    accept = c.locator('#invites-list').get_by_text('接受邀请')
    expect(accept).to_be_visible()
    queued_accept = accept.element_handle()
    expect(c.locator('#invites-list')).to_contain_text('Second team')
    other = c.context.new_page()
    other.goto(base)
    other.evaluate("g => localStorage.setItem('qclb.group-ver.v1.carol', JSON.stringify({[g]:2}))", second)
    expect(accept).to_have_count(0, timeout=3000)
    expect(c.locator('#invites-list')).to_contain_text('群版本')
    expect(c.locator('#invites-list')).not_to_contain_text('Second team')
    other.close()
    # An already queued click must still check the version at submission.
    queued_accept.evaluate('button => button.click()')
    expect(c.locator('#invites-error')).to_contain_text('群版本', timeout=3000)
    c.click('#invites-close')
    c.click('#invites-open')
    expect(c.locator('#invites-list')).to_contain_text('群版本')
    expect(accept).to_have_count(0)
    c.locator('#invites-list').get_by_text('拒绝').click()
    expect(c.locator('#invites-open')).to_be_hidden()
    expect(c.locator('[data-thread^="g:"]')).to_have_count(0)
    a.locator(f'[data-thread="{old_group}"]').click()
    expect(a.locator('#peer-name')).to_contain_text('版本异常')
    expect(a.locator('#send-btn')).to_be_disabled()
    assert not errors, errors
    print('Retention sync, group preview, search, draft, media release and offline cache OK', flush=True)


def main():
    expect.set_options(timeout=12000)
    with tempfile.TemporaryDirectory() as directory, sync_playwright() as pw:
        env = dict((k, v) for k, v in os.environ.items() if not k.upper().startswith('QCLB_'))
        env.update(HOST='127.0.0.1', PORT='0', QCLB_DATA_DIR=directory, QCLB_INVITE='',
                   QCLB_REQUIRE_DB='0', QCLB_RETENTION_DAYS='1', QCLB_SESSION_DAYS='7', QCLB_EXPERIMENTAL_MLS='0')
        service = subprocess.Popen(['node', '--import', './test/retention-clock.mjs', 'server.js'],
                                   env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=root)
        try:
            match = re.search(rb'listening on (http://127\.0\.0\.1:\d+) ', service.stdout.readline())

            def tick(action, ms):
                service.stdin.write(f'{action} {ms}\n'.encode())
                service.stdin.flush()
                assert service.stdout.readline().startswith(b'clock ')

            binary = os.getenv('QCLB_TEST_CHROMIUM') or (None if os.getenv('CI') else shutil.which('chromium'))
            browser = pw.chromium.launch(executable_path=binary, channel=None if binary else 'chromium')
            try:
                run(browser, match[1].decode(), Path(directory), tick)
            finally:
                browser.close()
        finally:
            service.terminate()
            service.wait()


if __name__ == '__main__':
    main()
