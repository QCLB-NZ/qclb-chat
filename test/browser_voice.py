"""Local Chromium fake audio device. No physical microphone is used."""
from playwright.sync_api import expect


def test_voice(sender, recipient, url):
    sender.context.grant_permissions(['microphone'], origin=url)
    uploads = []

    def observe(request):
        if request.method == 'POST' and request.url == url + '/api/files':
            uploads.append(request.post_data_buffer)

    sender.on('request', observe)
    sender.evaluate('''() => {
        const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        window.latePermission = new Promise(resolve => { window.grantLate = resolve; });
        navigator.mediaDevices.getUserMedia = async opts => {
            window.testDevice = get(opts);
            const stream = await window.testDevice;
            window.testTrack = stream.getAudioTracks()[0];
            await window.latePermission;
            return stream;
        };
    }''')
    sender.fill('#send-text', 'voice caption')
    sender.click('#voice')
    expect(sender.locator('#voice-stop')).to_be_disabled()
    # Resolve device acquisition separately from handing the stream to the app.
    # A missing test device must fail here instead of looking like a leaked microphone.
    sender.evaluate("async () => { await window.testDevice; }")
    assert sender.evaluate('testTrack.readyState') == 'live'
    sender.click('#voice-cancel')
    sender.evaluate('grantLate()')
    assert sender.evaluate('testTrack.readyState') == 'ended'
    sender.click('#voice')
    expect(sender.locator('#voice-stop')).to_be_enabled()
    sender.keyboard.press('Escape')
    expect(sender.locator('#voice-dialog')).not_to_be_visible()
    assert sender.evaluate('testTrack.readyState') == 'ended'
    expect(sender.locator('#draft')).not_to_be_visible()
    expect(sender.locator('#send-text')).to_have_value('voice caption')
    sender.click('#voice')
    expect(sender.locator('#voice-stop')).to_be_enabled()
    sender.evaluate("window.dispatchEvent(new Event('qclb-background'))")
    expect(sender.locator('#voice-dialog')).not_to_be_visible()
    assert sender.evaluate('testTrack.readyState') == 'ended'
    assert not uploads
    sender.click('#voice')
    expect(sender.locator('#voice-status')).to_contain_text('录音中')
    expect(sender.locator('#voice-status')).not_to_contain_text('· 0 /')
    sender.click('#voice-stop')
    expect(sender.locator('#voice-use')).to_be_visible()
    assert sender.evaluate('testTrack.readyState') == 'ended'
    preview = sender.locator('#voice-preview')
    expect(preview).to_have_js_property('readyState', 4)
    preview.evaluate('p => { p.loop = true; return p.play(); }')
    sender.evaluate("window.dispatchEvent(new Event('qclb-background'))")
    expect(preview).to_have_js_property('paused', True)
    expect(sender.locator('#voice-use')).to_be_visible()
    preview.evaluate('p => p.play()')
    sender.evaluate("""() => {
        Object.defineProperty(document, 'hidden', { configurable:true, value:true });
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    expect(preview).to_have_js_property('paused', True)
    position = preview.evaluate('p => p.currentTime')
    sender.evaluate("""() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    expect(preview).to_have_js_property('paused', True)
    expect(preview).to_have_js_property('currentTime', position)
    preview.evaluate('p => p.play()')
    expect(preview).to_have_js_property('paused', False)
    with sender.expect_download() as local:
        sender.locator('#voice-preview').evaluate('''player => {
            const link = document.createElement('a');
            link.href = player.src;
            link.download = 'test.webm';
            link.click();
        }''')
    recording = local.value.path().read_bytes()
    sender.click('#voice-use')
    expect(sender.locator('#draft-summary')).to_contain_text('语音')
    expect(sender.locator('#draft-size')).to_be_visible()
    expect(sender.locator('#voice')).to_be_disabled()
    assert recording and not uploads
    sender.click('#send-btn')
    expect(recipient.locator('.bubble').last).to_contain_text('voice caption')
    expect(recipient.locator('.bubble audio')).to_have_count(0)
    recipient.get_by_text('解密收听 · 语音', exact=False).click()
    expect(recipient.locator('.bubble audio')).to_have_js_property('readyState', 4)
    assert recipient.evaluate("document.querySelector('.bubble audio').paused")
    with recipient.expect_download() as download:
        recipient.get_by_text('保存 · 语音', exact=False).click()
    assert download.value.path().read_bytes() == recording
    assert len(uploads) == 1 and len(uploads[0]) == len(recording) + 16 and recording not in uploads[0]
    assert recipient.evaluate('document.body.scrollWidth <= innerWidth')
    recipient.set_viewport_size({'width':320, 'height':600})
    players = recipient.locator('.bubble audio')
    speeds = recipient.get_by_role('group', name='语音播放速度')
    expect(speeds.get_by_text('1 倍', exact=True)).to_have_attribute('aria-pressed', 'true')
    for rate in (1.5, 2, 1):
        option = speeds.get_by_text(f'{rate} 倍', exact=True)
        option.click()
        expect(option).to_have_attribute('aria-pressed', 'true')
        expect(players).to_have_js_property('playbackRate', rate)
        expect(players).to_have_js_property('paused', True)
    assert recipient.locator('#messages').evaluate('el => el.scrollWidth <= el.clientWidth')

    # Send a second encrypted copy of the fake recording. Keep the short clips
    # looping so the test can distinguish a pause from normal playback ending.
    recipient.set_input_files('#file', {'name':'second.webm', 'mimeType':'audio/webm', 'buffer':recording})
    recipient.click('#send-btn')
    recipient.get_by_text('解密收听 · second.webm').click()
    expect(players).to_have_count(2)
    expect(players.last).to_have_js_property('paused', True)
    players.first.evaluate('p => { p.loop = true; return p.play(); }')
    speeds.first.get_by_text('2 倍', exact=True).click()
    expect(players.first).to_have_js_property('playbackRate', 2)
    expect(players.first).to_have_js_property('paused', False)
    expect(players.last).to_have_js_property('playbackRate', 1)
    speeds.last.get_by_text('1 倍', exact=True).focus()
    for key, rate in [('ArrowRight', 1.5), ('End', 2), ('ArrowRight', 1),
                      ('ArrowLeft', 2), ('ArrowLeft', 1.5), ('Home', 1)]:
        recipient.keyboard.press(key)
        option = speeds.last.get_by_text(f'{rate} 倍', exact=True)
        expect(option).to_be_focused()
        expect(option).to_have_attribute('aria-pressed', 'true')
        expect(players.last).to_have_js_property('playbackRate', rate)
        expect(players.last).to_have_js_property('paused', True)
        expect(players.first).to_have_js_property('playbackRate', 2)
        expect(players.first).to_have_js_property('paused', False)
    recipient.locator('#send-text').press('End')
    expect(recipient.locator('#send-text')).to_be_focused()
    expect(players.last).to_have_js_property('playbackRate', 1)
    players.last.evaluate('p => { p.loop = true; return p.play(); }')
    expect(players.first).to_have_js_property('paused', True)
    expect(players.last).to_have_js_property('paused', False)
    recipient.evaluate("window.dispatchEvent(new Event('qclb-background'))")
    expect(players.last).to_have_js_property('paused', True)
    expect(players.first).to_have_js_property('paused', True)
    players.first.evaluate('p => p.play()')
    recipient.evaluate('''() => {
        Object.defineProperty(document, 'hidden', { configurable:true, value:true });
        document.dispatchEvent(new Event('visibilitychange'));
    }''')
    expect(players.first).to_have_js_property('paused', True)
    position = players.first.evaluate('p => p.currentTime')
    recipient.evaluate('''() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    }''')
    expect(players.first).to_have_js_property('paused', True)
    expect(players.first).to_have_js_property('currentTime', position)
    expect(players.first).to_have_js_property('playbackRate', 2)
    players.last.evaluate('p => p.play()')
    expect(players.last).to_have_js_property('paused', False)
    old = players.last.element_handle()
    recipient.click('#btn-back')
    expect(players).to_have_count(0)
    assert old.evaluate("p => p.paused && !p.hasAttribute('src')")
    recipient.set_viewport_size({'width':390, 'height':760})
    recipient.locator('[data-thread^="g:"]').click()
    recipient.get_by_text('解密收听 · 语音', exact=False).click()
    expect(players).to_have_js_property('playbackRate', 1)
    expect(players).to_have_js_property('paused', True)
    # The OS can resume a decrypted message while the preview dialog is open.
    sender.get_by_text('解密收听 · 语音', exact=False).click()
    message = sender.locator('.bubble audio')
    sender.click('#voice')
    expect(sender.locator('#voice-stop')).to_be_enabled()
    expect(sender.locator('#voice-status')).not_to_contain_text('· 0 /')
    sender.click('#voice-stop')
    expect(preview).to_be_visible()
    message.evaluate('p => { p.loop = true; return p.play(); }')
    preview.evaluate('p => p.play()')
    expect(message).to_have_js_property('paused', True)
    expect(preview).to_have_js_property('paused', False)
    message.evaluate('p => p.play()')
    expect(preview).to_have_js_property('paused', True)
    expect(message).to_have_js_property('paused', False)
    message.evaluate('p => p.pause()')
    sender.click('#voice-cancel')
    sender.remove_listener('request', observe)
    sender.context.clear_permissions()
    print('voice cancellation, microphone release, encrypted audio and manual playback OK', flush=True)
