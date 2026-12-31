"""Account recovery in isolated browser profiles, using only the temporary test server."""
import json
from playwright.sync_api import expect


def fail_next_read(page, target):
    page.evaluate("""target => {
        const read = Storage.prototype.getItem;
        Storage.prototype.getItem = function(key) {
            if (this === localStorage && key === target) {
                Storage.prototype.getItem = read;
                throw new DOMException('Storage unavailable', 'SecurityError');
            }
            return read.call(this, key);
        };
    }""", target)


def fail_next_write(page, target):
    page.evaluate('''target => {
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
            if (this === localStorage && key === target) {
                Storage.prototype.setItem = save;
                throw new DOMException('Storage full', 'QuotaExceededError');
            }
            return save.call(this, key, value);
        };
    }''', target)


def test_recovery(browser, url, password):
    username = 'david'
    errors = []

    viewport = {'width': 360, 'height': 740}

    def profile(context=None):
        page = context.new_page() if context else browser.new_page(viewport=viewport)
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

    result = original.locator('#backup-result')
    unlock = original.locator('#backup-password')
    check = original.locator('#backup-check')

    def select_backup(file_bytes):
        original.set_input_files('#backup-file', {'name':'david.json','mimeType':'application/json','buffer':file_bytes})

    def delay_read():
        original.evaluate('''() => {
            const input = document.querySelector('#backup-file');
            const change = input.onchange;
            input.onchange = event => {
                input.onchange = change;
                window.delayedCheck = change.call(input, event);
            };
            const read = File.prototype.text;
            File.prototype.text = function() {
                File.prototype.text = read;
                return new Promise(resolve => { window.resumeRead = () => resolve(read.call(this)); });
            };
        }''')
        select_backup(backup)
        expect(result).to_contain_text('正在本机检查')
        expect(check).to_be_disabled()

    def resume_read():
        original.evaluate('''async () => {
            window.resumeRead();
            await window.delayedCheck;
        }''')

    expect(unlock).to_be_disabled()
    delay_read()
    select_backup(b'{}')
    expect(result).to_contain_text('不是有效')
    resume_read()
    expect(result).to_contain_text('不是有效')
    expect(check).to_be_disabled()
    delay_read()
    original.click('#backup-close')
    original.click('#account-open')
    original.click('#backup-open')
    resume_read()
    expect(result).to_be_empty()
    expect(unlock).to_be_disabled()

    select_backup(backup)
    expect(result).to_contain_text('仍需输入解锁口令')
    unlock.fill(password)
    select_backup(json.dumps({**json.loads(backup),'username':'someone'}).encode())
    expect(result).to_contain_text('其他账号')
    expect(unlock).to_have_value('')
    expect(check).to_be_disabled()
    select_backup(backup)
    expect(result).to_contain_text('指纹匹配')
    expect(original.locator('#backup-warn')).to_be_visible()
    unlock.fill('wrong-unlock-password')
    check.click()
    expect(result).to_contain_text('解锁失败')
    expect(unlock).to_have_value('')
    expect(original.locator('#backup-warn')).to_be_visible()

    # A failed verification record must not invalidate a usable backup.
    fail_next_write(original, 'qclb.backup.david')
    unlock.fill(password)
    check.click()
    expect(result).to_contain_text('验证通过')
    expect(result).to_contain_text('未保存验证记录')
    expect(unlock).to_have_value('')
    expect(check).to_be_disabled()
    expect(original.locator('#backup-warn')).to_be_visible()
    assert original.evaluate("localStorage.getItem('qclb.backup.david') === null")
    select_backup(backup)
    expect(check).to_be_enabled()
    unlock.fill(password)
    check.click()
    expect(result).to_contain_text('验证通过')
    expect(unlock).to_have_value('')
    expect(check).to_be_disabled()
    original.click('#backup-close')
    original.context.set_offline(False)
    expect(original.locator('#backup-warn')).to_be_hidden()
    assert original.evaluate("localStorage.getItem('qclb.backup.david') !== null")
    assert original.evaluate("localStorage['qclb.identity.david']").encode() == backup

    restored = profile()
    authenticate(restored)
    with restored.expect_file_chooser() as chooser:
        restored.click('#recovery-dialog button[value=file]')
    chooser.value.set_files({'name':'backup.json','mimeType':'application/json','buffer':backup})
    expect(restored.locator('#import-status')).to_contain_text(old_fp)
    expect(restored.locator('#auth-submit')).to_be_enabled()

    # Check local trust records before committing an import. A failed read must
    # preserve both the stored value and the selected backup for a retry.
    known = 'qclb.known.david'
    valid = json.dumps({'old.contact':old_fp})
    calls = []
    restored.on('response', lambda r: calls.append((r.url.rsplit('/', 1)[-1], r.status))
                if r.url.endswith(('/api/login', '/api/logout', '/api/keys', '/api/users')) else None)
    for raw in ('badpins', '[]', valid):
        restored.evaluate('([k, v]) => localStorage.setItem(k, v)', [known, raw])
        if raw == valid:
            fail_next_read(restored, known)
        calls.clear()
        with restored.expect_response('**/api/login'):
            authenticate(restored)
        expect(restored.locator('#auth-submit')).to_be_enabled()
        assert calls == [('login', 200), ('logout', 200)]
        expect(restored.locator('#auth-msg')).to_contain_text('联系人指纹记录')
        expect(restored.locator('#auth-msg')).to_contain_text('保留本站数据')
        expect(restored.locator('#auth-msg')).not_to_contain_text('badpins')
        expect(restored.locator('#chat-view')).to_be_hidden()
        expect(restored.locator('#recovery-dialog')).to_be_hidden()
        assert restored.evaluate('([k, v]) => localStorage.getItem(k) === v', [known, raw])
        assert restored.evaluate("localStorage.getItem('qclb.identity.david') === null")
        assert restored.evaluate("localStorage.getItem('qclb.backup.david') === null")

    # The identity itself must still be saved before entering chat.
    fail_next_write(restored, 'qclb.identity.david')
    authenticate(restored)
    expect(restored.locator('#auth-msg')).to_contain_text('保存密钥失败')
    expect(restored.locator('#auth-view')).to_be_visible()
    assert restored.evaluate("localStorage.getItem('qclb.identity.david') === null")
    fail_next_write(restored, 'qclb.backup.david')
    authenticate(restored)
    expect(restored.locator('#toast')).to_contain_text('备份已恢复，但未保存验证记录')
    expect(restored.locator('#connection')).to_contain_text('已连接')
    expect(restored.locator('#me-fp')).to_have_text(old_fp)
    assert restored.evaluate("([k, fp]) => JSON.parse(localStorage[k])['old.contact'] === fp", [known, old_fp])
    expect(restored.locator('#backup-warn')).to_be_visible()
    assert restored.evaluate("localStorage.getItem('qclb.backup.david') === null")
    assert restored.evaluate("s => localStorage.getItem('qclb.identity.david') === s", backup.decode())
    restored.click('#account-open')
    restored.click('#btn-logout')
    restored.close()

    new = profile(browser.new_context(viewport=viewport))
    updates = []
    new.on('request', lambda req: updates.append(req.url) if req.url.endswith('/api/keys') else None)
    # An unreadable store is not proof that this is a new device.
    fail_next_read(new, 'qclb.identity.david')
    authenticate(new)
    expect(new.locator('#auth-msg')).to_contain_text('检查本机存储')
    expect(new.locator('#recovery-dialog')).to_be_hidden()
    authenticate(new)
    expect(new.locator('#recovery-dialog')).to_be_visible()
    expect(new.locator('#recovery-server')).to_contain_text(old_fp)
    expect(new.locator('#recovery-submit')).to_be_hidden()
    new.keyboard.press('Escape')
    expect(new.locator('#auth-msg')).to_contain_text('未更改')
    assert not updates

    def choose_reset(page):
        authenticate(page)
        page.click('#recovery-summary')
        page.fill('#recovery-name', 'other-user')
        expect(page.locator('#recovery-submit')).to_be_disabled()
        page.fill('#recovery-name', username)
        page.click('#recovery-submit')

    # If the local vault cannot store a recovery copy, do not change the account.
    new.evaluate("""() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
            if (key.startsWith('qclb.pending.')) throw new DOMException('Storage full', 'QuotaExceededError');
            return original.call(this, key, value);
        };
    }""")
    choose_reset(new)
    expect(new.locator('#auth-msg')).to_contain_text('未向服务器提交')
    assert not updates
    expect(original.locator('#me-fp')).to_have_text(old_fp)

    # A pending file read must not survive revocation of the original session.
    original.click('#account-open')
    original.click('#backup-open')
    delay_read()

    # An old-key login in another tab must not erase a reset still in flight.
    new.reload()
    sibling = profile(new.context)
    sibling.set_input_files('#f-import', {'name':'old.json','mimeType':'application/json','buffer':backup})
    expect(sibling.locator('#import-status')).to_contain_text(old_fp)
    held = []
    new.route('**/api/keys', lambda route: held.append(route), times=1)
    with new.expect_request('**/api/keys'):
        choose_reset(new)
    assert pending(new) == 1
    staged_fp = new.evaluate("""async () => {
        const { fingerprint } = await import('/qcrypto.js');
        const key = Object.keys(localStorage).find(k => k.startsWith('qclb.pending.david.'));
        return fingerprint(JSON.parse(localStorage[key]).pub);
    }""")
    authenticate(sibling)
    expect(sibling.locator('#connection')).to_contain_text('已连接')
    expect(sibling.locator('#me-fp')).to_have_text(old_fp)
    sibling.close()
    # The server commits the reset, but this tab misses its acknowledgement.
    lose_success_reply(held.pop())
    expect(new.locator('#auth-msg')).to_contain_text('未确认')
    assert pending(new) == 1
    expect(original.locator('#auth-view')).to_be_visible()
    resume_read()
    expect(original.locator('#backup-dialog')).to_be_hidden()
    expect(result).to_be_empty()
    expect(check).to_be_disabled()
    new.reload()
    authenticate(new)
    expect(new.locator('#connection')).to_contain_text('已连接')
    expect(new.locator('#me-fp')).to_have_text(staged_fp)
    assert staged_fp != old_fp
    new.click('#account-open')
    new.click('#backup-open')
    new.set_input_files('#backup-file', {'name':'old.json','mimeType':'application/json','buffer':backup})
    expect(new.locator('#backup-check')).to_be_disabled()
    expect(new.locator('#backup-result')).to_contain_text('指纹不一致')
    new.click('#backup-close')
    expect(new.locator('#backup-warn')).to_be_visible()
    assert len(updates) == 1 and pending(new) == 0
    authenticate(original)
    expect(original.locator('#recovery-local')).to_contain_text(old_fp)
    original.click('#recovery-cancel')
    expect(original.locator('#auth-msg')).to_contain_text('未更改')
    expect(new.locator('#chat-view')).to_be_visible()

    # A damaged recovery copy cannot justify switching back to an old local key.
    new_fp = new.locator('#me-fp').inner_text()
    replacement = new.evaluate("localStorage['qclb.identity.david']").encode()
    recovery_calls = []
    original.on('request', lambda req: recovery_calls.append(req.url.rsplit('/', 1)[-1])
                if req.url.endswith(('/api/login', '/api/logout', '/api/keys')) else None)
    original.evaluate("""({x, y}) => {
        const key = 'qclb.pending.david.' + x + '.' + y;
        localStorage[key] = 'bad_copy_test';
        window.keptPending = () => localStorage.getItem(key) === 'bad_copy_test';
    }""", json.loads(replacement)['pub'])
    with original.expect_response('**/api/logout') as ended:
        authenticate(original)
    assert ended.value.status == 200
    expect(original.locator('#auth-msg')).to_contain_text('备份')
    expect(original.locator('#auth-msg')).not_to_contain_text('bad_copy')
    expect(original.locator('#recovery-dialog')).to_be_hidden()
    assert recovery_calls == ['login', 'logout']
    assert original.evaluate('window.keptPending()')
    assert original.evaluate("s => localStorage['qclb.identity.david'] === s", backup.decode())

    # Explicit restore still takes precedence and a rejected write leaves both copies intact.
    original.set_input_files('#f-import', {'name':'new.json','mimeType':'application/json','buffer':replacement})
    expect(original.locator('#import-status')).to_contain_text(new_fp)
    original.evaluate("""async () => {
        const { localUploads } = await import('/upload-store.js');
        const uploads = localUploads({user:'david'});
        await uploads.enable();
        uploads.close();
        localStorage['qclb.cache.v1.david'] = 'old cache';
        localStorage['qclb.drafts.v1.david'] = 'old drafts';
    }""")
    copies = ['qclb.' + key + '.v1.david' for key in ('cache', 'drafts', 'uploads')]
    before = original.evaluate("keys => keys.map(k => localStorage.getItem(k))", copies)
    assert all(before)
    fail_next_write(original, 'qclb.identity.david')
    original.once('dialog', lambda d: d.accept())
    authenticate(original)
    expect(original.locator('#auth-msg')).to_contain_text('保存密钥失败')
    expect(original.locator('#chat-view')).to_be_hidden()
    assert original.evaluate('window.keptPending()')
    assert original.evaluate("localStorage['qclb.identity.david']").encode() == backup
    assert original.evaluate("localStorage['qclb.backup.david']") == old_fp
    assert original.evaluate("keys => keys.map(k => localStorage.getItem(k))", copies) == before
    original.once('dialog', lambda d: d.accept())
    authenticate(original)
    expect(original.locator('#connection')).to_contain_text('已连接')
    expect(original.locator('#me-fp')).to_have_text(new_fp)
    assert pending(original) == 0
    assert original.evaluate("localStorage['qclb.backup.david']") == new_fp
    original.wait_for_function("keys => keys.every(k => localStorage.getItem(k) === null)", arg=copies)

    def stage_local_copy(damage):
        original.evaluate("""damage => {
            const saved = localStorage['qclb.identity.david'];
            const blob = JSON.parse(saved);
            const {x, y} = blob.pub;
            const key = 'qclb.pending.david.' + x + '.' + y;
            localStorage[key] = damage === 'truncated'
                ? JSON.stringify({...blob, ct:blob.ct.slice(4)}) : (damage ?? saved);
            window.stagedMatches = () => localStorage.getItem(key) === saved;
        }""", damage)

    # A duplicate or damaged pending copy must not cause a rewrite of a usable saved key.
    for damage in (None, '{', 'null', 'truncated'):
        stage_local_copy(damage)
        original.reload()
        fail_next_write(original, 'qclb.identity.david')
        authenticate(original)
        expect(original.locator('#connection')).to_contain_text('已连接')
        expect(original.locator('#me-fp')).to_have_text(new_fp)
        assert pending(original) == 0 and 'keys' not in recovery_calls
        assert original.evaluate("s => localStorage['qclb.identity.david'] === s", replacement.decode())
        assert original.evaluate("localStorage['qclb.backup.david']") == new_fp

    # Republishing the same local identity after a remote reset keeps its verification.
    other = profile()
    choose_reset(other)
    expect(other.locator('#connection')).to_contain_text('已连接')
    expect(other.locator('#me-fp')).not_to_have_text(new_fp)
    expect(original.locator('#auth-view')).to_be_visible()
    original.reload()
    # A rejected retry must not remove a repaired copy another tab may need.
    stage_local_copy('{')
    original.route('**/api/keys', lambda route: route.fulfill(status=409, json={'error':'换钥冲突'}), times=1)
    choose_reset(original)
    expect(original.locator('#auth-msg')).to_contain_text('换钥冲突')
    assert original.evaluate('window.stagedMatches()')
    choose_reset(original)
    expect(original.locator('#connection')).to_contain_text('已连接')
    assert pending(original) == 0
    expect(original.locator('#me-fp')).to_have_text(new_fp)
    assert original.evaluate("localStorage['qclb.backup.david']") == new_fp
    other.close()

    # Registration was acknowledged but the final local write ran out of space.
    # Enter should promote the pending copy via login, never register again.
    retry = profile()
    attempts = []
    retry.on('request', lambda req: attempts.append(req.url.rsplit('/', 1)[-1])
             if req.url.endswith(('/api/register', '/api/login', '/api/keys')) else None)
    retry.evaluate('''() => {
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
            if (key === 'qclb.identity.local.retry') {
                Storage.prototype.setItem = save;
                window.matchesStaged = () => localStorage.getItem(key) === value;
                throw new DOMException('Storage full', 'QuotaExceededError');
            }
            return save.call(this, key, value);
        };
    }''')
    retry.click('#tab-register')
    retry.fill('#f-username', 'local.retry')
    retry.fill('#f-password', password)
    retry.fill('#f-password2', password)
    retry.click('#auth-submit')
    expect(retry.locator('#auth-msg')).to_contain_text('保存密钥失败')
    assert pending(retry) == 1 and not retry.evaluate('window.matchesStaged()')
    expect(retry.locator('#tab-login')).to_have_attribute('aria-pressed', 'true')
    expect(retry.locator('#auth-msg')).to_contain_text('注册成功')
    expect(retry.locator('#f-password2')).to_have_value('')
    expect(retry.locator('#auth-submit')).to_be_focused()
    retry.keyboard.press('Enter')
    expect(retry.locator('#connection')).to_contain_text('已连接')
    assert attempts == ['register', 'login']
    assert pending(retry) == 0 and retry.evaluate('window.matchesStaged()')
    retry.close()

    # A dot is valid in an account name. Logging in as 'family' must not
    # remove the only recovery copy from an interrupted 'family.mobile' signup.
    shared = profile()
    shared.route('**/api/register', lose_success_reply, times=1)
    shared.click('#tab-register')
    shared.fill('#f-username', 'family.mobile')
    shared.fill('#f-password', password)
    shared.fill('#f-password2', password)
    shared.click('#auth-submit')
    expect(shared.locator('#auth-msg')).to_contain_text('未确认')
    assert pending(shared) == 1
    shared.reload()
    shared.click('#tab-register')
    shared.fill('#f-username', 'family')
    shared.fill('#f-password', password)
    shared.fill('#f-password2', password)
    shared.click('#auth-submit')
    expect(shared.locator('#connection')).to_contain_text('已连接')
    assert pending(shared) == 1
    shared.reload()
    shared.fill('#f-username', 'family.mobile')
    shared.fill('#f-password', password)
    shared.click('#auth-submit')
    expect(shared.locator('#connection')).to_contain_text('已连接')
    assert pending(shared) == 0
    shared.close()

    assert not errors, errors
    new.context.close()
    original.close()
    print('safe reset, interrupted registration and key change recovery OK', flush=True)
