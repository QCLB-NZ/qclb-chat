"""An accepted block or message can outlive a page that did not receive its ACK."""
import json
from pathlib import Path
import tempfile
from time import monotonic
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import expect
from browser_reconnect import test_reconnect

chunk = 524288
password = 'resume-test-only'


def test_upload_resume(browser, base, data):
    errors = []

    def register(name, width):
        page = browser.new_context(viewport={'width':width, 'height':640}).new_page()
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

    def relogin(between=None):
        if between:
            sender.goto('about:blank')
            between()
        if sender.url == 'about:blank':
            sender.goto(base)
        else:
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
                # Commit the second chunk without delivering its response.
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

    def hold_upload(source, caption, saved=True):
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
        if saved:
            expect(sender.locator('#queue')).to_contain_text('已存续传副本')

    def interrupt(source, caption, between=None, pause=False):
        nonlocal mode
        hold_upload(source, caption)
        if pause:
            previous = sender.viewport_size
            sender.set_viewport_size({'width':320, 'height':640})
            status = sender.locator('#queue small')
            assert status.evaluate('el => el.scrollWidth <= el.clientWidth')
            # Lose the acknowledgement while offline. The saved copy must be
            # distinguishable from a transfer that only survives in this tab.
            sender.context.set_offline(True)
            try:
                held.pop().abort('internetdisconnected')
                expect(status.first).to_have_text('离线 · 联网后重试')
                assert status.first.evaluate('el => el.scrollWidth <= el.clientWidth')
                recovery = sender.locator('.pending .failed small').last
                expect(recovery).to_have_text('可续传 · 已保存')
                assert recovery.evaluate('el => el.scrollWidth <= el.clientWidth')
                assert counts() == [1, 1]
                sender.locator('#queue').get_by_text('暂停', exact=True).click()
            finally:
                sender.context.set_offline(False)
            expect(sender.locator('#connection')).to_contain_text('已连接')
            expect(sender.locator('.paused-upload')).to_contain_text('已保存')
            expiry = sender.locator('.paused-upload time')
            expect(expiry).to_contain_text('本机副本')
            assert expiry.evaluate('el => el.scrollWidth <= el.clientWidth')
            deadline = expiry.get_attribute('datetime')
            assert sender.evaluate('document.body.scrollWidth <= innerWidth')
            assert status.evaluate('el => el.scrollWidth <= el.clientWidth')
            sender.set_viewport_size(previous)
            sender.click('#btn-back')
            expect(sender.locator('#resume-inbox')).to_have_text('待续传附件 · 1')
            sender.click('#resume-inbox')
            sender.evaluate("window.dispatchEvent(new Event('online'))")
            expect(sender.locator('.paused-upload')).to_contain_text(source.name)
            assert len(history) == 1 and offsets == [0, chunk]
        mode = ''
        relogin(between)
        if pause:
            sender.click('[data-thread=recipient]')
            expect(sender.locator('.paused-upload time')).to_have_attribute('datetime', deadline)
            sender.click('#btn-back')
        if not pause:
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

    def deleting(response):
        return response.request.method == 'DELETE' and '/api/files/upload?' in response.url

    def counts():
        return sender.evaluate("""async () => {
          const db = await new Promise(resolve => {
            const open = indexedDB.open('qclb-uploads-v1');
            open.onsuccess = () => resolve(open.result);
          });
          const tx = db.transaction(['records','ciphertext']);
          const results = ['records','ciphertext'].map(s => tx.objectStore(s).count());
          await new Promise(resolve => tx.oncomplete=resolve);
          db.close();
          return results.map(r => r.result);
        }""")

    def confirm_removed():
        deadline = monotonic() + 10
        while counts() != [0, 0] and monotonic() < deadline:
            sender.wait_for_timeout(50)
        assert counts() == [0, 0]
        expect(sender.locator('#resume-inbox')).to_be_hidden()
        assert not list((data / 'upload-progress').glob('*.json'))

    def take_over_after_close():
        # The second tab signs in before the first tab releases its Web Lock.
        # Observe the real lock callback rather than assuming a fixed delay.
        second = sender.context.new_page()
        second.on('pageerror', lambda err: errors.append(err.name))
        second.add_init_script("""{
          const original = navigator.locks.request.bind(navigator.locks);
          navigator.locks.request = (id, options, claim) => original(id, options, lock => {
            if (id.startsWith('qclb.upload.') && !lock) window.busyUpload = true;
            return claim(lock);
          });
        }""")
        try:
            second.goto(base)
            second.fill('#f-username', 'uploader')
            second.fill('#f-password', password)
            second.click('#auth-submit')
            expect(second.locator('#connection')).to_contain_text('已连接')
            second.wait_for_function('window.busyUpload === true')
            expect(second.locator('#resume-inbox')).to_be_hidden()
            sender.goto('about:blank')
            second.bring_to_front()
            second.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(second.locator('#resume-inbox')).to_have_text('待续传附件 · 1')
            second.click('#resume-inbox')
            expect(second.locator('.paused-upload')).to_have_count(1)
            expect(second.locator('.paused-upload')).to_contain_text('待确认续传')
            second.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(second.locator('.paused-upload')).to_have_count(1)
        finally:
            second.close()
        relogin()

    direct = sender.locator('[data-thread=recipient]')

    def quote_from_recipient(text):
        receiver.fill('#send-text', text)
        receiver.click('#send-btn')
        expect(receiver.locator('#queue')).to_be_empty()
        expect(sender.locator('.bubble').last).to_have_text(text)
        sender.locator('.meta').last.get_by_text('回复').click()
        expect(sender.locator('#draft-summary')).to_contain_text(text)

    def recall_last():
        receiver.once('dialog', lambda d: d.accept())
        receiver.locator('[data-recall]').last.click()
        expect(receiver.locator('.recalled').last).to_contain_text('我撤回')

    with tempfile.TemporaryDirectory() as files:
        small = Path(files) / 'private-resume.bin'
        contents = b'private bytes!' + bytes(range(256)) * 6000
        small.write_bytes(contents)
        direct.click()
        quote_from_recipient('keep this quote')
        interrupt(small, 'direct checkpoint message', pause=True)
        small.unlink()
        resume(direct, small)
        check_download(receiver.get_by_text('下载 · private-resume.bin', exact=True), contents,
                       'direct checkpoint message')
        expect(receiver.locator('blockquote')).to_contain_text('keep this quote')
        sender.click('#btn-back')
        # Suspend the expiry timer and reach the saved deadline without a
        # visibilitychange. Only a manually paused original should survive.
        small.write_bytes(contents)
        for wake in ('focus', 'pageshow', 'confirm'):
            direct.click()
            if wake == 'focus':
                hold_upload(small, 'expire while paused')
                sender.locator('#queue').get_by_text('暂停', exact=True).click()
                held.pop().abort()
                mode = ''
            else:
                interrupt(small, 'expire before confirmation')
                sender.click('#resume-inbox')
            item = sender.locator('.paused-upload')
            expect(item.locator('time')).to_be_visible()
            with sender.expect_response(deleting) as deletion:
                sender.evaluate("""wake => {
                  const now = Date.now, confirm = window.confirm;
                  const deadline = Date.parse(document.querySelector('.paused-upload time').dateTime);
                  try {
                    if (wake === 'confirm') {
                      window.confirm = () => { Date.now = () => deadline; return true; };
                      document.querySelector('.paused-upload button').click();
                    } else {
                      Date.now = () => deadline;
                      window.dispatchEvent(wake === 'focus' ? new FocusEvent('focus') :
                        new PageTransitionEvent('pageshow', { persisted:true }));
                    }
                  } finally { Date.now = now; window.confirm = confirm; }
                }""", wake)
                if wake == 'focus':
                    expect(item).to_contain_text('仅本页')
                    expect(item.locator('time')).to_have_count(0)
                    expect(item.get_by_text('继续', exact=True)).to_be_enabled()
                    assert counts() == [0, 0]
                    item.get_by_text('放弃', exact=True).click()
            assert deletion.value.ok
            expect(sender.locator('#queue')).to_be_empty()
            confirm_removed()
            assert len(history) == 1 and offsets == [0, chunk]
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

        small.write_bytes(contents[:3*chunk])
        interrupt(small, 'second conversation')
        expect(group).to_contain_text('附件待确认续传')
        take_over_after_close()
        expect(group).to_contain_text('附件待确认续传')
        direct.click()
        interrupt(small, 'discard after restart')
        expect(direct).to_contain_text('附件待确认续传')
        inbox = sender.locator('#resume-inbox')
        expect(inbox).to_have_text('待续传附件 · 2')
        sender.set_viewport_size({'width':320, 'height':640})
        inbox.click()
        picker = sender.locator('#resume-dialog')
        expect(picker).to_be_visible()
        expect(picker.locator('#resume-list button')).to_have_count(2)
        expect(picker.locator('time')).to_have_count(2)
        expect(picker).not_to_contain_text(small.name)
        expect(picker).not_to_contain_text('second conversation')
        assert picker.evaluate('el => el.scrollWidth <= el.clientWidth')
        sender.keyboard.press('Escape')
        expect(picker).not_to_be_visible()
        expect(sender.locator('#resume-list')).to_be_empty()
        inbox.click()
        picker.get_by_role('button', name='recipient 单聊 · 1 件').click()
        expect(sender.locator('#peer-name')).to_have_text('recipient')
        expect(sender.locator('.paused-upload').get_by_text('续传', exact=True)).to_be_focused()
        assert offsets == [0, chunk] and len(history) == 1
        with sender.expect_response(deleting) as deletion:
            sender.locator('.paused-upload').get_by_text('放弃', exact=True).click()
        assert deletion.value.ok
        sender.click('#btn-back')
        expect(inbox).to_have_text('待续传附件 · 1')
        inbox.click()
        expect(sender.locator('#peer-name')).to_have_text('Resume group')
        expect(picker).not_to_be_visible()
        sender.set_viewport_size({'width':360, 'height':640})
        with sender.expect_response(deleting) as deletion:
            sender.locator('.paused-upload').get_by_text('放弃', exact=True).click()
        assert deletion.value.ok
        expect(sender.locator('#queue')).to_be_empty()
        assert not list((data / 'upload-progress').glob('*.json'))
        # Fill both saved slots in the group and pause a tab-only upload
        # in the direct chat. Expiry must update the open picker in place.
        sender.set_viewport_size({'width':320, 'height':640})
        for index in range(3):
            if index == 2:
                sender.click('#btn-back')
                direct.click()
            hold_upload(small, 'private picker caption', saved=index < 2)
            sender.locator('#queue').get_by_text('暂停', exact=True).click()
            held.pop().abort()
            mode = ''
            if index == 1:
                times = sender.locator('.paused-upload time')
                expect(times).to_have_count(2)
                deadlines = sorted(times.evaluate_all('els => els.map(el => el.dateTime)'))
                assert deadlines[0] < deadlines[1]
        sender.click('#btn-back')
        inbox.click()
        choice = picker.get_by_role('button', name='Resume group 群聊 · 2 件')
        choice.focus()
        expect(picker).not_to_contain_text(small.name)
        expect(picker).not_to_contain_text('private picker caption')
        for deadline in deadlines:
            expect(picker.locator('time')).to_have_count(1)
            expiry = choice.locator('time')
            expect(expiry).to_have_attribute('datetime', deadline)
            clock = sender.evaluate('t => new Date(t).toTimeString().slice(0, 8)', deadline)
            expect(expiry).to_have_text(f'本机副本最早 {clock} 到期')
            assert picker.evaluate('el => el.scrollWidth <= el.clientWidth')
            assert expiry.evaluate('el => el.scrollWidth <= el.clientWidth')
            sender.evaluate("""t => {
              const now = Date.now;
              try {
                Date.now = () => Date.parse(t);
                window.dispatchEvent(new FocusEvent('focus'));
              } finally { Date.now = now; }
            }""", deadline)
            expect(choice).to_be_focused()
        expect(picker.locator('time')).to_have_count(0)
        choice.click()
        for index, remaining in enumerate((2, 1, 1)):
            if index == 2:
                sender.click('#btn-back')
                inbox.click()
            expect(sender.locator('.paused-upload')).to_have_count(remaining)
            with sender.expect_response(deleting) as deletion:
                sender.locator('.paused-upload').first.get_by_text('放弃', exact=True).click()
            assert deletion.value.ok
        confirm_removed()
        sender.set_viewport_size({'width':360, 'height':640})
        # A changed roster revokes this queued destination even with an open page.
        sender.click('#btn-back')
        group.click()
        interrupt(small, 'cancel after group leave')
        expect(group).to_contain_text('附件待确认续传')
        group.click()
        # One restored job and a second actively uploading file are both
        # addressed to the old roster. Hold a committed PUT without its ACK.
        mode = 'block'
        sender.set_input_files('#file', small)
        sender.fill('#send-text', 'never send to a changed roster')
        sender.click('#send-btn')
        wait_held()
        expect(sender.locator('.pending')).to_have_count(2)
        assert counts() == [2, 2]
        receiver.click('#group-edit')
        receiver.once('dialog', lambda d: d.accept())
        with sender.expect_response(deleting) as group_cancel:
            receiver.click('#group-leave')
        assert group_cancel.value.ok
        expect(sender.locator('#peer-fp')).to_contain_text('1 位')
        expect(sender.locator('#queue')).to_be_empty()
        expect(sender.locator('#send-text')).to_have_value('never send to a changed roster')
        expect(sender.locator('#draft-summary')).to_have_text(small.name)
        held.pop().abort()
        mode = ''
        confirm_removed()
        assert len(history) == 2 and offsets == [0, chunk, 0, chunk]
        expect(receiver.locator('#messages')).not_to_contain_text('never send to a changed roster')

        # Lose both delivery paths after committing the file message. On reload,
        # the initial feed must remove the saved request without uploading again.
        sender.click('#btn-back')
        direct.click()
        receiver.click('[data-thread=uploader]')
        sender.route('**/api/messages?*', lambda route: held.append(route), times=1)
        sender.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        wait_held()
        poll = held.pop()

        def lose_result(route):
            assert route.fetch().ok
            held.append(route)

        history.clear()
        sender.route('**/api/messages', lose_result, times=1)
        sender.set_input_files('#file', small)
        sender.fill('#send-text', 'commit before refresh')
        sender.click('#send-btn')
        wait_held()
        expect(sender.locator('#queue')).to_contain_text('已存续传副本')
        expect(receiver.locator('.bubble').filter(has_text='commit before refresh')).to_have_count(1)
        assert counts() == [1, 1]
        relogin()
        poll.abort()
        held.pop().abort()
        confirm_removed()
        direct.click()
        expect(sender.locator('.bubble').filter(has_text='commit before refresh')).to_have_count(1)
        assert len(history) == 1
        assert sum(m.get('clientId') == history[0]['clientId']
                   for m in json.loads((data / 'db.json').read_text())['messages']) == 1

        # A recall can race the upload, arrive while waiting for confirmation,
        # or happen entirely while the sending page is closed.
        quote_from_recipient('remove during upload')
        mode = 'block'
        offsets.clear()
        history.clear()
        sender.set_input_files('#file', small)
        sender.fill('#send-text', 'unsent caption')
        sender.click('#send-btn')
        wait_held()
        with sender.expect_response(deleting) as live_cancel:
            recall_last()
        held.pop().abort()
        assert live_cancel.value.ok
        confirm_removed()
        expect(sender.locator('#queue')).to_be_empty()
        expect(sender.locator('#send-text')).to_have_value('unsent caption')
        expect(sender.locator('#draft-summary')).to_have_text(small.name)
        sender.click('#clear-draft')
        sender.fill('#send-text', '')

        for offline in (False, True):
            text = 'remove offline' if offline else 'remove after reload'
            quote_from_recipient(text)
            with sender.expect_response(deleting) as dropped:
                interrupt(small, 'never forward this', recall_last if offline else None)
                if not offline:
                    expect(direct).to_contain_text('附件待确认续传')
                    recall_last()
            assert dropped.value.ok
            confirm_removed()
            direct.click()
            expect(sender.locator('#queue')).to_be_empty()
            expect(sender.locator('#messages')).not_to_contain_text(text)
            assert len(history) == 1 and offsets == [0, chunk]
        expect(receiver.locator('#messages')).not_to_contain_text('never forward this')
        test_reconnect(sender, receiver, 'uploader')

        interrupt(small, 'clear even after a storage failure')
        expect(direct).to_contain_text('附件待确认续传')
        settings()
        sender.evaluate("""() => {
          const original = IDBObjectStore.prototype.delete;
          IDBObjectStore.prototype.delete = function(...args) {
            if (this.name === 'ciphertext') {
              IDBObjectStore.prototype.delete = original;
              throw new DOMException('unavailable', 'UnknownError');
            }
            return original.apply(this, args);
          };
        }""")
        sender.once('dialog', lambda d: d.accept())
        with sender.expect_response(deleting) as cleared:
            control.click()
        assert cleared.value.ok
        expect(control).to_have_text('重试清除续传副本')
        expect(sender.locator('#resume-inbox')).to_be_hidden()
        assert counts() == [1, 1]
        control.click()
        expect(control).to_have_text('开启续传保存')
        confirm_removed()
        sender.once('dialog', lambda d: d.accept())
        control.click()
        expect(control).to_have_text('清除并停用续传保存')
        sender.click('#storage-close')
        direct.click()

        # Replace the other account's test identity while no sender is running.
        def replace_recipient_key():
            replacement = browser.new_page()
            replacement.on('pageerror', lambda err: errors.append(err.name))
            replacement.goto(base)
            replacement.fill('#f-username', 'recipient')
            replacement.fill('#f-password', password)
            replacement.click('#auth-submit')
            replacement.click('#recovery-summary')
            replacement.fill('#recovery-name', 'recipient')
            replacement.click('#recovery-submit')
            expect(replacement.locator('#connection')).to_contain_text('已连接')
            expect(receiver.locator('#auth-view')).to_be_visible()
            replacement.close()

        with sender.expect_response(deleting, timeout=30000) as key_cancel:
            interrupt(small, 'cancel on key change', replace_recipient_key)
        assert key_cancel.value.ok
        confirm_removed()
        direct.click()
        expect(sender.locator('#key-warn')).to_contain_text('公钥已变更')
        expect(sender.locator('#queue')).to_be_empty()
        assert len(history) == 1 and offsets == [0, chunk]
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
    sender.context.close()
    receiver.context.close()
    print('Mobile reload, direct and group resume, discard, quote recalls, roster and key changes, lost final ACK OK', flush=True)
