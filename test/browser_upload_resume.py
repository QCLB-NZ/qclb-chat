"""An accepted block or message can outlive a page that did not receive its ACK."""
import json
from pathlib import Path
import tempfile
from time import monotonic
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import expect

chunk = 524288
password = 'resume-test-only'


def test_upload_resume(browser, base, data):
    errors = []

    def register(name, width):
        page = browser.new_page(viewport={'width':width, 'height':640})
        page.set_default_timeout(16000)
        page.on('pageerror', lambda err: errors.append(err.name))
        page.goto(base)
        page.click('#tab-register')
        page.fill('#f-username', name)
        page.fill('#f-password', password)
        page.fill('#f-password2', password)
        page.click('#auth-submit')
        expect(page.locator('#connection')).to_contain_text('已连接')
        return page

    sender, receiver = register('uploader', 360), register('recipient', 1000)

    def relogin():
        sender.reload(wait_until='domcontentloaded')
        sender.fill('#f-username', 'uploader')
        sender.fill('#f-password', password)
        sender.click('#auth-submit')
        expect(sender.locator('#connection')).to_contain_text('已连接')

    def settings():
        sender.click('#account-open')
        sender.click('#storage-open')
        expect(sender.locator('#upload-toggle')).to_be_visible()

    settings()
    control = sender.locator('#upload-toggle')
    expect(control).to_have_text('开启续传保存')
    sender.once('dialog', lambda d: d.accept())
    control.click()
    expect(control).to_have_text('清除并停用续传保存')
    assert sender.locator('#storage-dialog').evaluate('el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight')
    sender.click('#storage-close')
    receiver.click('[data-thread=uploader]')

    history, offsets, held, mode = [], [], [], ''

    def intercept(route):
        req = route.request
        if req.method == 'POST':
            history.append(req.post_data_json)
        elif req.method == 'PUT':
            offset = int(parse_qs(urlparse(req.url).query)['offset'][0])
            offsets.append(offset)
            if mode == 'block' and offset == chunk:
                # The server commits the second chunk. Drop the whole page
                # before delivering the response or scheduling any retry.
                ack = route.fetch()
                assert ack.ok and ack.json()['offset'] == 2 * chunk
                held.append(route)
                return
        route.continue_()

    sender.route('**/api/files/upload*', intercept)

    def wait_held():
        deadline = monotonic() + 15
        while not held and monotonic() < deadline:
            sender.wait_for_timeout(50)
        assert len(held) == 1

    def interrupt(source, caption):
        nonlocal mode
        mode = 'block'
        history.clear()
        offsets.clear()
        held.clear()
        sender.set_input_files('#file', source)
        sender.fill('#send-text', caption)
        sender.click('#send-btn')
        wait_held()
        assert offsets == [0, chunk]
        expect(sender.locator('#queue')).to_contain_text('已存续传副本')
        mode = ''
        relogin()
        held.pop().abort()

    def resume(thread, source):
        expect(thread).to_contain_text('附件待确认续传')
        expect(sender.locator('#resume-inbox')).to_have_text('待续传附件 · 1')
        sender.click('#resume-inbox')
        item = sender.locator('.paused-upload')
        expect(item).to_contain_text(source.name)
        assert sender.evaluate('document.body.scrollWidth <= innerWidth')
        assert item.locator('small').evaluate('el => el.scrollWidth <= el.clientWidth')
        expect(sender.locator('#toast')).to_be_hidden()
        sender.evaluate("window.dispatchEvent(new Event('online'))")
        sender.once('dialog', lambda d: d.dismiss())
        item.get_by_text('续传', exact=True).click()
        expect(item).to_be_visible()
        assert len(history) == 1 and offsets == [0, chunk]
        sender.once('dialog', lambda d: d.accept())
        item.get_by_text('续传', exact=True).click()
        expect(sender.locator('#queue')).to_be_empty(timeout=20000)
        assert len(history) == 2 and history[0] == history[1]
        assert offsets == list(range(0, history[0]['size'], chunk))

    def check_download(button, original, caption):
        expect(receiver.locator('.bubble').filter(has_text=caption)).to_have_count(1)
        with receiver.expect_download() as download:
            button.click()
        assert download.value.path().read_bytes() == original
        db = (data / 'db.json').read_text()
        assert caption not in db
        assert sum(m.get('clientId') == history[0]['clientId'] for m in json.loads(db)['messages']) == 1
        assert not list((data / 'upload-progress').glob('*.json'))

    direct = sender.locator('[data-thread=recipient]')
    with tempfile.TemporaryDirectory() as files:
        small = Path(files) / 'private-resume.bin'
        contents = b'private bytes!' + bytes(range(256)) * 6000
        small.write_bytes(contents)
        direct.click()
        interrupt(small, 'direct checkpoint message')
        small.unlink()
        resume(direct, small)
        check_download(receiver.get_by_text('下载 · private-resume.bin', exact=True), contents,
                       'direct checkpoint message')
        sender.click('#btn-back')
        sender.click('#create-group')
        sender.fill('#group-title', 'Resume group')
        sender.check('#members input[value=recipient]')
        sender.click('#group-save')
        expect(sender.locator('#peer-name')).to_have_text('Resume group')
        receiver.locator('[data-thread^="g:"]').filter(has_text='Resume group').click()
        large = Path(files) / 'private-large-resume.bin'
        contents = b'large test file' + bytes(range(256)) * 32800
        large.write_bytes(contents)
        interrupt(large, 'group checkpoint message')
        large.unlink()
        group = sender.locator('[data-thread^="g:"]').filter(has_text='Resume group')
        resume(group, large)
        check_download(receiver.locator('.file-transfer button'), contents, 'group checkpoint message')

        sender.click('#btn-back')
        direct.click()
        small.write_bytes(contents[:3*chunk])
        interrupt(small, 'discard after restart')
        expect(direct).to_contain_text('附件待确认续传')
        direct.click()
        with sender.expect_response(lambda r: r.request.method == 'DELETE' and '/api/files/upload?' in r.url) as deletion:
            sender.locator('.paused-upload').get_by_text('放弃', exact=True).click()
        assert deletion.value.ok
        expect(sender.locator('#queue')).to_be_empty()
        assert not list((data / 'upload-progress').glob('*.json'))
        sender.click('#btn-back')
        settings()
        sender.once('dialog', lambda d: d.accept())
        control.click()
        expect(control).to_have_text('开启续传保存')
        sender.click('#storage-close')
        relogin()
        direct.click()
        expect(sender.locator('#queue')).to_be_empty()
        assert not errors, errors
    sender.close()
    receiver.close()
    print('Mobile reload, confirmed-only direct and group resume, exact bytes and discard OK', flush=True)
