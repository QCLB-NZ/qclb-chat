"""A recall on the second page must win over an offline transmission retry."""
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import expect


def test_reconnect(sender, peer, target):
    # Two temporary accounts fill exactly one page without hitting the per-account
    # message limit. The browser and server use their normal encryption and API.
    def fill_one_page():
        peer.evaluate("""async to => {
          const Q = await import('/qcrypto.js');
          async function api(path, body, token) {
            const headers = {'Content-Type':'application/json'};
            if (token) headers.Authorization = 'Bearer ' + token;
            const response = await fetch('/api/' + path, {
              method:body ? 'POST' : 'GET', headers, body:JSON.stringify(body)
            });
            if (!response.ok) throw new Error(path + ' ' + response.status);
            return response.json();
          }
          for (const username of ['pagefillone', 'pagefilltwo']) {
            const { privateKey, pubJwk:pubKey } = await Q.generateIdentity();
            const auth = await Q.deriveAuth(username, crypto.randomUUID());
            await api('register', { username, auth, pubKey });
            const { token } = await api('login', { username, auth });
            const { users } = await api('users', undefined, token);
            const base = await Q.derivePairBase(privateKey, users.find(u => u.username === to).pubKey);
            for (let i = 0; i < 100; i++) {
              const ct = await Q.encryptMessage(base, username, to, 'history ' + i);
              await api('messages', { to, ...ct }, token);
            }
          }
        }""", target)

    def recalled_reply(source, *, newer_draft=None, during_encryption=False, second_page=False):
        peer.fill('#send-text', source)
        peer.click('#send-btn')
        expect(sender.locator('.bubble').last).to_have_text(source)
        sender.locator('.meta').last.get_by_text('回复').click()
        sender.on('request', record)
        sender.fill('#send-text', 'cancel this reply')
        if during_encryption:
            # Hold the actual encryption result until connectivity changes.
            sender.evaluate("""() => {
              const encrypt = SubtleCrypto.prototype.encrypt;
              SubtleCrypto.prototype.encrypt = async function(...args) {
                SubtleCrypto.prototype.encrypt = encrypt;
                const result = await encrypt.apply(this, args);
                const button = document.getElementById('send-btn');
                await new Promise(resolve => {
                  button.addEventListener('finish-reply', resolve, { once:true });
                  button.dataset.replyReady = 'true';
                });
                delete button.dataset.replyReady;
                return result;
              };
            }""")
            sender.click('#send-btn')
            expect(sender.locator('#send-btn')).to_have_attribute('data-reply-ready', 'true')
        sender.context.set_offline(True)
        try:
            # Drop any already-running long poll that might otherwise see the recall.
            sender.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(sender.locator('#connection')).to_contain_text('重连')
            if during_encryption:
                sender.dispatch_event('#send-btn', 'finish-reply')
            else:
                sender.click('#send-btn')
            expect(sender.locator('#queue .failed')).to_have_count(1)
            if second_page or newer_draft:
                sender.locator('.meta').last.get_by_text('回复').click()
                sender.fill('#send-text', 'second offline reply')
                sender.click('#send-btn')
                expect(sender.locator('#queue .failed')).to_have_count(2)
            if newer_draft:
                sender.fill('#send-text', newer_draft)
            if second_page:
                sender.fill('#send-text', 'keep this message')
                sender.click('#send-btn')
                expect(sender.locator('#queue .failed')).to_have_count(3)
                fill_one_page()
            peer.once('dialog', lambda dialog: dialog.accept())
            peer.locator('[data-recall]').last.click()
            expect(peer.locator('#messages')).not_to_contain_text(source)
            expect(sender.locator('.bubble').last).to_have_text(source)
            assert 'send' not in order, order
            order.clear()
        finally:
            sender.context.set_offline(False)
        try:
            if second_page:
                expect(peer.locator('.bubble').last).to_have_text('keep this message')
            expect(sender.locator('#queue')).to_be_empty()
            expect(sender.locator('#messages')).not_to_contain_text(source)
            expect(peer.locator('#messages')).not_to_contain_text('cancel this reply')
            expect(sender.locator('#send-text')).to_have_value(newer_draft or 'cancel this reply')
            expect(sender.locator('#draft')).to_be_hidden()
            expect(sender.locator('#draft-summary')).to_be_empty()
            recovered = sender.locator('#recovered-replies')
            if second_page or newer_draft:
                expect(peer.locator('#messages')).not_to_contain_text('second offline reply')
                expect(recovered).to_be_visible()
                expect(recovered).not_to_contain_text(source)
                count = sender.locator('#recovered-count')
                expect(count).to_contain_text('2' if newer_draft else '1')
                assert recovered.evaluate('el => el.scrollWidth <= el.clientWidth && document.body.scrollWidth <= innerWidth')
                retrieve = sender.locator('#recover-reply')
                expect(retrieve).to_be_disabled()
                sender.fill('#send-text', '')
                # A wrapped recall notice must not cover the recovery controls.
                assert recovered.evaluate("""bar => {
                    const toast = document.getElementById('toast').getBoundingClientRect();
                    const box = bar.getBoundingClientRect();
                    return !toast.height || toast.bottom <= box.top || toast.top >= box.bottom;
                }""")
                retrieve.click()
                # A newer draft leaves both replies queued. Otherwise the first
                # reply was already restored automatically into the empty input.
                expect(sender.locator('#send-text')).to_have_value(
                    'cancel this reply' if newer_draft else 'second offline reply')
                expect(sender.locator('#draft-summary')).to_be_empty()
                if newer_draft:
                    expect(count).to_contain_text('1')
                    expect(retrieve).to_be_disabled()
                    sender.once('dialog', lambda dialog: dialog.dismiss())
                    sender.click('#discard-reply')
                    expect(count).to_contain_text('1')
                    sender.once('dialog', lambda dialog: dialog.accept())
                    sender.click('#discard-reply')
                    expect(sender.locator('#send-text')).to_have_value('cancel this reply')
            expect(recovered).to_be_hidden()
            # Local draft saving is opt-in. Recovery here must stay in memory.
            assert sender.evaluate("user => localStorage.getItem('qclb.drafts.v1.' + user) === null", target)
            sender.fill('#send-text', '')
        finally:
            sender.remove_listener('request', record)

    order = []

    def record(request):
        url = urlparse(request.url)
        if url.path != '/api/messages':
            return
        if request.method == 'GET' and parse_qs(url.query)['wait'] == ['0']:
            order.append('sync')
        elif request.method == 'POST':
            order.append('send')

    recalled_reply('recall on second page', second_page=True)
    assert order == ['sync', 'sync', 'send'], order
    order.clear()
    recalled_reply('recall with newer draft', newer_draft='keep this newer draft')
    assert order == ['sync'], order
    order.clear()
    recalled_reply('offline while encrypting', during_encryption=True)
    assert order == ['sync'], order
    print('Reconnect restores only unsent text, preserves newer drafts and retries unrelated messages OK', flush=True)
