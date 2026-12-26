"""Test real browser retries and cancellation against the temporary server."""
from playwright.sync_api import expect
from urllib.parse import urlparse, parse_qs


def test_upload(sender, recipient):
    chunk = 512 * 1024
    data = b'private chunked file data' * 45000
    file = {'name':'resume-test.bin', 'mimeType':'application/octet-stream', 'buffer':data}
    starts, offsets = [], []

    def lost_reply(route):
        request = route.request
        if request.method == 'POST':
            starts.append(request.post_data_json)
        elif request.method == 'PUT':
            offsets.append(int(parse_qs(urlparse(request.url).query)['offset'][0]))
            if len(offsets) == 2:
                committed = route.fetch()
                assert committed.ok and committed.json()['offset'] == 2 * chunk
                route.fulfill(status=503, json={'error':'reply unavailable'})
                return
        route.continue_()

    pattern = '**/api/files/upload*'
    sender.route(pattern, lost_reply)
    sender.set_input_files('#file', file)
    sender.click('#send-btn')
    expect(sender.locator('.pending progress')).to_be_visible()
    with recipient.expect_download() as download:
        recipient.get_by_text('下载 · resume-test.bin').click()
    assert download.value.path().read_bytes() == data
    assert offsets == [0, chunk, 2 * chunk]
    assert len(starts) == 2 and starts[0] == starts[1] and set(starts[0]) == {'size', 'clientId'}
    assert starts[0]['size'] == len(data) + 16
    expect(sender.locator('.pending')).to_have_count(0)
    sender.unroute(pattern, lost_reply)

    held = []
    def hold_chunk(route):
        if route.request.method == 'PUT':
            held.append(route)
        else:
            route.continue_()

    sender.route(pattern, hold_chunk)
    sender.set_input_files('#file', {**file, 'name':'cancelled.bin'})
    with sender.expect_request(lambda req: req.method == 'PUT' and '/api/files/upload?' in req.url):
        sender.click('#send-btn')
    expect(sender.locator('.pending progress')).to_have_js_property('value', 0)
    assert sender.evaluate('document.body.scrollWidth <= innerWidth')
    with sender.expect_response(lambda res: res.request.method == 'DELETE' and '/api/files/upload?' in res.url) as cancelled:
        sender.get_by_text('取消上传').click()
    assert cancelled.value.ok
    held[0].abort()
    sender.unroute(pattern, hold_chunk)
    expect(sender.locator('.pending')).to_have_count(0)
    expect(sender.locator('#messages')).not_to_contain_text('cancelled.bin')
    expect(recipient.locator('#messages')).not_to_contain_text('cancelled.bin')
    print('lost chunk response, resume, exact download and upload cancellation OK', flush=True)
