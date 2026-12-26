"""Account recovery in isolated browser profiles, using only the temporary test server."""
import json
from playwright.sync_api import expect


def test_recovery(browser, url, password):
    username = 'david'
    errors = []

    def profile():
        page = browser.new_page(viewport={'width': 360, 'height': 740})
        page.on('pageerror', lambda err: errors.append(str(err)))
        page.set_default_timeout(12000)
        page.goto(url)
        return page

    def authenticate(page):
        page.fill('#f-username', username)
        page.fill('#f-password', password)
        page.click('#auth-submit')

    def lose_success_reply(route):
        response = route.fetch()
        assert response.status == 200
        route.abort()

    def pending(page):
        return page.evaluate("Object.keys(localStorage).filter(k => k.startsWith('qclb.pending.')).length")

    original = profile()
    original.route('**/api/register', lose_success_reply, times=1)
    original.click('#tab-register')
    original.fill('#f-password2', password)
    authenticate(original)
    expect(original.locator('#auth-msg')).to_contain_text('未确认')
    assert pending(original) == 1
    original.reload()
    authenticate(original)
    expect(original.locator('#connection')).to_contain_text('已连接')
    assert pending(original) == 0
    old_fp = original.locator('#me-fp').inner_text()

    with original.expect_download() as download:
        original.click('#account-open')
        original.click('#btn-export')
    backup = download.value.path().read_bytes()
    # A download request is not proof that a usable file was saved.
    expect(original.locator('#backup-warn')).to_be_visible()
    original.click('#account-open')
    original.click('#backup-open')
    original.context.set_offline(True)

    def verify_backup(file_bytes, secret, expected):
        original.set_input_files('#backup-file', {'name':'david.json','mimeType':'application/json','buffer':file_bytes})
        original.fill('#backup-password', secret)
        original.click('#backup-check')
        expect(original.locator('#backup-result')).to_contain_text(expected)
        expect(original.locator('#backup-password')).to_have_value('')

    verify_backup(b'{}', password, '不是有效')
    verify_backup(json.dumps({**json.loads(backup),'username':'someone'}).encode(), password, '其他账号')
    verify_backup(backup, 'wrong-unlock-password', '解锁失败')
    expect(original.locator('#backup-warn')).to_be_visible()
    verify_backup(backup, password, '验证通过')
    original.click('#backup-close')
    original.context.set_offline(False)
    expect(original.locator('#backup-warn')).to_be_hidden()
    assert original.evaluate("localStorage['qclb.identity.david']").encode() == backup

    restored = profile()
    authenticate(restored)
    with restored.expect_file_chooser() as chooser:
        restored.click('#recovery-dialog button[value=file]')
    chooser.value.set_files({'name':'backup.json','mimeType':'application/json','buffer':backup})
    expect(restored.locator('#import-status')).to_contain_text(old_fp)
    authenticate(restored)
    expect(restored.locator('#me-fp')).to_have_text(old_fp)
    restored.click('#account-open')
    restored.click('#btn-logout')
    restored.close()

    new = profile()
    updates = []
    new.on('request', lambda req: updates.append(req.url) if req.url.endswith('/api/keys') else None)
    authenticate(new)
    expect(new.locator('#recovery-dialog')).to_be_visible()
    expect(new.locator('#recovery-server')).to_contain_text(old_fp)
    expect(new.locator('#recovery-submit')).to_be_hidden()
    new.keyboard.press('Escape')
    expect(new.locator('#auth-msg')).to_contain_text('未更改')
    assert not updates

    def choose_reset():
        authenticate(new)
        new.click('#recovery-summary')
        new.fill('#recovery-name', 'other-user')
        expect(new.locator('#recovery-submit')).to_be_disabled()
        new.fill('#recovery-name', username)
        new.click('#recovery-submit')

    # If the local vault cannot store a recovery copy, do not change the account.
    new.evaluate("""() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
            if (key.startsWith('qclb.pending.')) throw new DOMException('Storage full', 'QuotaExceededError');
            return original.call(this, key, value);
        };
    }""")
    choose_reset()
    expect(new.locator('#auth-msg')).to_contain_text('未向服务器提交')
    assert not updates
    expect(original.locator('#me-fp')).to_have_text(old_fp)

    # The server committed the change but the client missed its acknowledgement.
    new.reload()
    new.route('**/api/keys', lose_success_reply, times=1)
    choose_reset()
    expect(new.locator('#auth-msg')).to_contain_text('未确认')
    assert pending(new) == 1
    expect(original.locator('#auth-view')).to_be_visible()
    new.reload()
    authenticate(new)
    expect(new.locator('#connection')).to_contain_text('已连接')
    expect(new.locator('#me-fp')).not_to_have_text(old_fp)
    new.click('#account-open')
    new.click('#backup-open')
    new.set_input_files('#backup-file', {'name':'old.json','mimeType':'application/json','buffer':backup})
    new.fill('#backup-password', password)
    new.click('#backup-check')
    expect(new.locator('#backup-result')).to_contain_text('指纹不一致')
    new.click('#backup-close')
    expect(new.locator('#backup-warn')).to_be_visible()
    assert len(updates) == 1 and pending(new) == 0
    authenticate(original)
    expect(original.locator('#recovery-local')).to_contain_text(old_fp)
    original.click('#recovery-cancel')
    expect(original.locator('#auth-msg')).to_contain_text('未更改')
    expect(new.locator('#chat-view')).to_be_visible()
    assert not errors, errors
    new.close()
    original.close()
    print('safe reset, interrupted registration and key change recovery OK', flush=True)
