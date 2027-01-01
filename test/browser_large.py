"""Large files use a separate temporary server so default-limit tests stay intact."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from time import monotonic
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import expect, sync_playwright
from browser_upload_store import test_upload_store
from browser_upload_resume import test_upload_resume

root = Path(__file__).resolve().parents[1]


def run(browser, base, data, source):
    errors, saved = [], []

    def register(name, width):
        page = browser.new_page(viewport={'width':width, 'height':640})
        page.set_default_timeout(18000)
        page.on('pageerror', lambda err: errors.append(err.name))
        page.goto(base)
        page.click('#tab-register')
        page.fill('#f-username', name)
        page.fill('#f-password', 'large-test-only')
        page.fill('#f-password2', 'large-test-only')
        page.click('#auth-submit')
        expect(page.locator('#connection')).to_contain_text('已连接')
        expect(page.locator('#attach')).to_have_attribute('title', '加密附件，最大 9 MiB')
        return page

    a, b = register('first', 1080), register('second', 320)
    a.click('[data-thread=second]')
    b.click('[data-thread=first]')
    b.on('download', lambda d: saved.append(d.suggested_filename))
    # Exhaust timed retries without disrupting the sync connection.
    attempts = []
    def disconnect(route):
        attempts.append(route.request.post_data_buffer)
        route.abort('connectionfailed')

    b.route('**/api/files', disconnect)
    b.set_input_files('#file', {'name':'retry.bin', 'mimeType':'application/octet-stream', 'buffer':b'test'})
    b.click('#send-btn')
    status = b.locator('#queue .failed small').first
    for attempt in range(1, 4):
        expect(status).to_have_text(f'等待自动重试 {attempt}/3')
        assert status.evaluate('el => el.scrollWidth <= el.clientWidth')
    expect(status).to_have_text('发送中断，请手动重试')
    assert len(attempts) == 4
    b.locator('#queue').get_by_role('button', name='重试', exact=True).click()
    expect(status).to_have_text('等待自动重试 1/3')
    assert len(attempts) == 5 and len(set(attempts)) == 1
    b.locator('#queue').get_by_text('放弃', exact=True).click()
    b.unroute('**/api/files', disconnect)
    chunk = 524288
    contents = b'private large contents!' + bytes(range(256)) * 32771
    source.write_bytes(contents)
    excessive = source.with_name('above-limit.bin')
    with excessive.open('wb') as f:
        f.truncate(9 * 1048576 + 1)
    a.set_input_files('#file', excessive)
    expect(a.locator('#toast')).to_have_text('附件最大 9 MiB')
    expect(a.locator('#draft')).not_to_be_visible()
    starts, offsets, delayed = [], [], []

    def lost_ack(route):
        request = route.request
        if request.method == 'POST':
            starts.append(request.post_data_json)
        elif request.method == 'PUT':
            offsets.append(int(parse_qs(urlparse(request.url).query)['offset'][0]))
            if len(offsets) == 2:
                res = route.fetch()
                assert res.ok and res.json()['offset'] == 2 * chunk
                route.fulfill(status=503, json={'error':'lost acknowledgement'})
                return
            if len(offsets) == 4:
                res = route.fetch()
                assert res.ok and res.json()['offset'] == 4 * chunk
                delayed.append(route)
                return
        route.continue_()

    a.route('**/api/files/upload*', lost_ack)
    a.set_input_files('#file', source)
    expect(a.locator('#draft-summary')).to_contain_text('8.0 MiB')
    a.click('#send-btn')
    expect(a.locator('#queue')).to_contain_text('等待自动重试 1/3')
    deadline = monotonic() + 18
    while not delayed and monotonic() < deadline:
        a.wait_for_timeout(50)
    assert len(delayed) == 1
    a.locator('#queue').get_by_text('暂停', exact=True).click()
    expect(a.locator('.paused-upload')).to_contain_text('仅本页')
    delayed.pop().abort()
    a.evaluate("window.dispatchEvent(new Event('online'))")
    expect(a.locator('[data-thread=second]')).to_contain_text('附件已暂停')
    expect(a.locator('#resume-inbox')).to_have_text('待续传附件 · 1')
    expect(b.locator('.file-transfer')).to_have_count(0)
    assert len(starts) == 2 and len(offsets) == 4
    a.locator('#queue').get_by_text('继续', exact=True).click()
    expect(b.locator('.file-transfer strong')).to_have_text(source.name)
    expect(a.locator('#queue')).to_be_empty()
    expect(a.locator('#resume-inbox')).to_be_hidden()
    assert offsets == [chunk * i for i in range(17)]
    assert len(starts) == 3 and starts[0] == starts[1] == starts[2]
    assert starts[0]['fileVersion'] == 2 and starts[0]['size'] == len(contents) + 17 * 16
    assert set(starts[0]) == {'size', 'fileVersion', 'clientId'}
    for item in data.rglob('*'):
        if item.is_file():
            raw = item.read_bytes()
            assert source.name.encode() not in raw and b'private large contents!' not in raw
    requests, held = [], []
    mode = 'hold'

    def receive(route):
        part = int(parse_qs(urlparse(route.request.url).query)['part'][0])
        requests.append(part)
        if mode == 'hold' and part == 1:
            held.append(route)
        elif mode == 'hold-third' and part == 2:
            held.append(route)
        elif mode == 'corrupt' and part == 1:
            response = route.fetch()
            body = response.body()
            route.fulfill(response=response, body=bytes([body[0] ^ 1]) + body[1:])
        elif mode == 'interrupted' and part == 2:
            route.abort('internetdisconnected')
        elif mode == 'retry' and part == 3 and requests.count(3) == 1:
            route.fulfill(status=503)
        else:
            route.continue_()

    b.route('**/api/files?message=*', receive)
    button = b.locator('.file-transfer button').last
    pause = b.get_by_role('button', name='暂停下载', exact=True)
    resume = b.get_by_role('button', name='继续下载', exact=True)

    def pause_second():
        requests.clear()
        with b.expect_request('**/api/files?message=*&part=1'):
            button.click()
        expect(button).to_have_text('取消下载')
        expect(b.locator('.file-transfer progress')).to_have_js_property('value', chunk-16)
        assert b.evaluate('document.body.scrollWidth <= innerWidth && document.querySelector("#messages").scrollWidth <= document.querySelector("#messages").clientWidth')

    def after_sleep(action, rollback=False):
        # Simulate a suspended mobile page. Its wall clock changed, while
        # scheduled timer callbacks have not yet had a chance to run.
        assert b.evaluate("""([action, rollback]) => {
          const saved = Date.now;
          const tick = performance.now.bind(performance);
          Date.now = () => saved() + (rollback ? -3600000 : 120001);
          // An adjusted system clock must not preserve verified bytes indefinitely.
          if (rollback) performance.now = () => tick() + 120001;
          try {
            if (action === 'foreground') document.dispatchEvent(new Event('visibilitychange'));
            else if (action === 'pageshow') window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted:true }));
            else if (action === 'focus') window.dispatchEvent(new Event('focus'));
            else document.querySelector('.file-transfer button').click();
            return document.querySelector('.file-transfer button').textContent;
          } finally {
            Date.now = saved;
            if (rollback) delete performance.now;
          }
        }""", [action, rollback]) == '下载文件'
        expect(button).to_have_text('下载文件')
        expect(b.locator('.file-transfer progress')).not_to_be_visible()

    # Check the live countdown and an immediate refresh after a suspended tab wakes.
    pause_second()
    b.evaluate('''() => {
        window.realNow = Date.now;
        window.now = Date.now();
        const offset = performance.now() - window.now;
        Date.now = () => window.now;
        performance.now = () => window.now + offset;
    }''')
    try:
        pause.click()
        expect(resume).to_be_visible()
        held.pop().abort()
        transfer = b.locator('.file-transfer')
        expect(transfer).to_contain_text('已暂停，本页进度最多再保留 120 秒')
        b.evaluate('window.now += 1000')
        expect(transfer).to_contain_text('再保留 119 秒')
        assert '再保留 60 秒' in transfer.evaluate('''el => {
          window.now += 59500;
          document.dispatchEvent(new Event('visibilitychange'));
          return el.textContent;
        }''')
        assert '再保留 50 秒' in transfer.evaluate('''el => {
          window.now += 10000;
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted:true }));
          return el.textContent;
        }''')
        assert '再保留 40 秒' in transfer.evaluate('''el => {
          window.now += 10000;
          window.dispatchEvent(new Event('focus'));
          return el.textContent;
        }''')
        with b.expect_request('**/api/files?message=*&part=1'):
            resume.click()
        b.evaluate('window.now += 60000; document.dispatchEvent(new Event("visibilitychange"))')
        expect(transfer).to_contain_text('已校验')
        expect(pause).to_be_visible()
        button.click()
        held.pop().abort()
        assert requests == [0, 1, 1] and not saved
    finally:
        b.evaluate('Date.now = window.realNow; delete window.realNow; delete window.now; delete performance.now')

    # Retrying the same block must not renew the lifetime of verified bytes.
    pause_second()
    pause.click()
    expect(resume).to_be_visible()
    held.pop().abort()
    b.evaluate('window.realNow = Date.now; Date.now = () => window.realNow() + 60000')
    try:
        with b.expect_request('**/api/files?message=*&part=1'):
            resume.click()
        pause.click()
        expect(resume).to_be_visible()
        held.pop().abort()
    finally:
        b.evaluate('Date.now = window.realNow; delete window.realNow')
    after_sleep('foreground')
    assert requests == [0, 1, 1] and not saved

    # A newly verified block does earn a fresh pause window.
    pause_second()
    pause.click()
    expect(resume).to_be_visible()
    held.pop().abort()
    mode = 'hold-third'
    b.evaluate('window.realNow = Date.now; Date.now = () => window.realNow() + 60000')
    try:
        with b.expect_request('**/api/files?message=*&part=2'):
            resume.click()
        pause.click()
        expect(resume).to_be_visible()
        held.pop().abort()
        b.evaluate('Date.now = () => window.realNow() + 120001; document.dispatchEvent(new Event("visibilitychange"))')
        expect(resume).to_be_visible()
        expect(b.locator('.file-transfer progress')).to_have_js_property('value', 2 * (chunk-16))
        button.click()
        assert requests == [0, 1, 1, 2] and not saved
    finally:
        b.evaluate('Date.now = window.realNow; delete window.realNow')
    mode = 'hold'

    for action, rollback in [('foreground', False), ('pageshow', False), ('focus', False),
                             ('continue', False), ('focus', True), ('continue', True)]:
        pause_second()
        pause.click()
        expect(resume).to_be_visible()
        held.pop().abort()
        after_sleep(action, rollback)
        assert requests == [0, 1] and not saved

    pause_second()
    button.click()
    held.pop().abort()
    expect(button).to_have_text('下载文件')
    assert requests == [0, 1]
    pause_second()
    pause.click()
    expect(resume).to_be_visible()
    held.pop().abort()
    b.evaluate("window.dispatchEvent(new Event('online'))")
    expect(b.locator('.file-transfer')).to_contain_text('已暂停')
    expect(b.locator('.file-transfer progress')).to_have_js_property('value', chunk-16)
    assert requests == [0, 1] and not saved
    with b.expect_request('**/api/files?message=*&part=1'):
        resume.click()
    expect(pause).to_be_visible()
    assert requests == [0, 1, 1]
    pause.click()
    expect(resume).to_be_visible()
    b.click('#btn-back')
    expect(b.locator('.file-transfer')).to_have_count(0)
    held.pop().abort()
    b.click('[data-thread=first]')
    expect(button).to_have_text('下载文件')
    requests.clear()
    mode = 'corrupt'
    button.click()
    expect(b.locator('.file-transfer')).to_contain_text('分块校验失败')
    assert requests == [0, 1] and not saved
    mode = 'interrupted'
    for cancel in (True, False):
        requests.clear()
        button.click()
        expect(resume).to_be_visible(timeout=18000)
        expect(b.locator('.file-transfer')).to_contain_text('网络中断，本页进度最多再保留')
        assert requests == [0, 1, 2, 2, 2, 2] and not saved
        expect(b.locator('.file-transfer progress')).to_have_js_property('value', 2 * (chunk-16))
        assert b.evaluate('document.querySelector("#messages").scrollWidth <= document.querySelector("#messages").clientWidth')
        if cancel:
            b.get_by_role('button', name='取消下载', exact=True).click()
            expect(button).to_have_text('下载文件')
    mode = 'retry'
    with b.expect_download() as download:
        resume.click()
    assert requests == [0, 1, 2, 2, 2, 2, 2, 3, *range(3, 17)]
    assert download.value.path().read_bytes() == contents and saved == [source.name]
    expect(button).to_have_text('重新保存')
    after_sleep('save')
    assert saved == [source.name]
    for count, action in enumerate(('pageshow', 'focus', 'save'), start=2):
        requests.clear()
        with b.expect_download():
            button.click()
        expect(button).to_have_text('重新保存')
        after_sleep(action, rollback=action == 'save')
        assert saved == [source.name] * count

    # Recall while a new transfer is waiting for another block.
    b.click('#btn-back')
    b.click('[data-thread=first]')
    mode = 'hold'
    pause_second()
    a.once('dialog', lambda dialog: dialog.accept())
    a.locator('[data-recall]').last.click()
    expect(b.locator('.recalled')).to_contain_text('first撤回')
    held.pop().abort()
    expect(b.locator('.file-transfer')).to_have_count(0)
    assert requests == [0, 1] and saved == [source.name] * 4 and not errors, errors
    assert not list((data / 'attachments').iterdir())
    print('large encrypted attachment, lost ACK, corruption, retry, mobile cancellation and recall OK', flush=True)


def main():
    expect.set_options(timeout=12000)
    with tempfile.TemporaryDirectory() as data, sync_playwright() as pw:
        env = dict((k, v) for k, v in os.environ.items() if not k.upper().startswith('QCLB_'))
        env.update(HOST='127.0.0.1', PORT='0', QCLB_DATA_DIR=data, QCLB_INVITE='', QCLB_MAX_FILE_MIB='9')
        service = subprocess.Popen(['node','server.js'], env=env, stdout=subprocess.PIPE, cwd=root)
        try:
            match = re.search(rb'listening on (http://127\.0\.0\.1:\d+) ', service.stdout.readline())
            binary = os.getenv('QCLB_TEST_CHROMIUM') or (None if os.getenv('CI') else shutil.which('chromium'))
            browser = pw.chromium.launch(executable_path=binary, channel=None if binary else 'chromium')
            try:
                test_upload_store(browser, match[1].decode())
                with tempfile.TemporaryDirectory() as files:
                    run(browser, match[1].decode(), Path(data), Path(files) / '大文件测试-private-name.bin')
                test_upload_resume(browser, match[1].decode(), Path(data))
            finally:
                browser.close()
        finally:
            service.terminate()
            service.wait()


if __name__ == '__main__':
    main()
