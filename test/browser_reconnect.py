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

    peer.fill('#send-text', 'recall on second page')
    peer.click('#send-btn')
    expect(sender.locator('.bubble').last).to_have_text('recall on second page')
    sender.locator('.meta').last.get_by_text('回复').click()
    sender.context.set_offline(True)
    try:
        # Drop any already-running long poll that might otherwise see the recall.
        sender.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        expect(sender.locator('#connection')).to_contain_text('重连')
        for count, text in enumerate(['cancel this reply', 'keep this message'], 1):
            sender.fill('#send-text', text)
            sender.click('#send-btn')
            expect(sender.locator('#queue .failed')).to_have_count(count)
        fill_one_page()
        peer.once('dialog', lambda dialog: dialog.accept())
        peer.locator('[data-recall]').last.click()
        expect(peer.locator('#messages')).not_to_contain_text('recall on second page')
        expect(sender.locator('.bubble').last).to_have_text('recall on second page')

        order = []

        def record(request):
            url = urlparse(request.url)
            if url.path != '/api/messages':
                return
            if request.method == 'GET' and parse_qs(url.query)['wait'] == ['0']:
                order.append('sync')
            elif request.method == 'POST':
                order.append('send')

        sender.on('request', record)
    finally:
        sender.context.set_offline(False)
    expect(peer.locator('.bubble').last).to_have_text('keep this message')
    expect(sender.locator('#queue')).to_be_empty()
    expect(sender.locator('#messages')).not_to_contain_text('recall on second page')
    expect(peer.locator('#messages')).not_to_contain_text('cancel this reply')
    sender.remove_listener('request', record)
    assert order == ['sync', 'sync', 'send'], order
    print('Reconnect consumes second-page recall before retrying unrelated message OK', flush=True)
