"""The owner can invite a user without granting access to the existing conversation."""
from datetime import datetime, timedelta, timezone
from playwright.sync_api import expect


def test_invites(owner, member, target):
    def invite():
        owner.click('#group-edit')
        expect(owner.locator('#member-search')).to_have_value('')
        owner.fill('#member-search', 'car')
        button = owner.locator('[data-member=carol] .invite-action')
        owner.once('dialog', lambda d: d.accept())
        button.click()
        expect(button).to_have_text('已邀请')
        owner.click('#group-cancel')
        expect(owner.locator('#invites-open')).to_be_visible()
        expect(member.locator('#invites-open')).not_to_be_visible()
        expect(target.locator('#invites-open')).to_be_visible()
        expect(target.locator('#contacts')).not_to_contain_text('Secret team')
        target.click('#invites-open')
        expect(target.locator('#invites-list strong')).to_have_text('Secret team')
        expect(target.locator('#invites-list')).to_contain_text('alice 邀请你加入')
        expect(target.locator('#invites-list')).not_to_contain_text('bob')
        expect(target.locator('#invites-list')).not_to_contain_text('before joining')
        assert target.locator('#invites-dialog').evaluate('e => e.scrollWidth <= e.clientWidth')

    # Advance one offline client at a time. The other can still resolve the
    # real invitation because the test server's clock has not moved.
    def expire_offline(page):
        page.context.set_offline(True)
        try:
            page.clock.fast_forward(23 * 3600 * 1000)
            expect(page.locator('#invites-open')).to_have_text('群邀请 · 1')
            page.clock.fast_forward(3601 * 1000)
            expect(page.locator('#invites-open')).to_be_hidden()
            expect(page.locator('#invites-dialog')).to_be_hidden()
            expect(page.locator('#invites-list')).to_be_empty()
            if page == owner:
                button = owner.locator('[data-member=carol] .invite-action')
                expect(button).to_have_text('邀请')
                expect(button).to_be_enabled()
                owner.click('#group-cancel')
        finally:
            page.clock.set_system_time(datetime.now(timezone.utc))
            page.context.set_offline(False)

    # Simulate a suspended timer without advancing the server or firing visibilitychange.
    def expire_on_wake(page, event):
        assert page.evaluate("""event => {
            const now = Date.now;
            try {
                Date.now = () => now() + 25 * 3600 * 1000;
                window.dispatchEvent(event === 'focus' ? new FocusEvent('focus') :
                    new PageTransitionEvent('pageshow', { persisted:true }));
                return document.querySelector('#invites-open').hidden;
            } finally { Date.now = now; }
        }""", event), event

    target.set_viewport_size({'width':320, 'height':600})
    invite()
    owner.click('#invites-open')
    expect(owner.locator('#invites-list')).to_contain_text('等待 carol 确认')
    owner.locator('#invites-list').get_by_text('撤回邀请').click()
    expect(target.locator('#invites-dialog')).not_to_be_visible()
    expect(owner.locator('#invites-open')).not_to_be_visible()
    invite()
    target.locator('#invites-list').get_by_text('拒绝').click()
    expect(owner.locator('#invites-open')).not_to_be_visible()
    expect(target.locator('#invites-open')).not_to_be_visible()

    invite()
    expire_on_wake(target, 'focus')
    expect(target.locator('#invites-dialog')).to_be_hidden()
    expect(target.locator('#invites-list')).to_be_empty()
    owner.click('#invites-open')
    owner.locator('#invites-list').get_by_text('撤回邀请').click()
    expect(owner.locator('#invites-open')).to_be_hidden()
    invite()
    owner.click('#group-edit')
    action = owner.locator('[data-member=carol] .invite-action')
    expect(action).to_have_text('已邀请')
    expire_on_wake(owner, 'pageshow')
    expect(action).to_have_text('邀请')
    expect(action).to_be_enabled()
    owner.click('#group-cancel')
    target.locator('#invites-list').get_by_text('拒绝').click()
    expect(target.locator('#invites-open')).to_be_hidden()
    print('invitation expiry on focus and BFCache restore OK', flush=True)

    target.clock.install(time=datetime.now(timezone.utc) + timedelta(hours=2))
    invite()
    expire_offline(target)
    owner.click('#invites-open')
    owner.locator('#invites-list').get_by_text('撤回邀请').click()
    expect(owner.locator('#invites-open')).to_be_hidden()
    owner.clock.install(time=datetime.now(timezone.utc) - timedelta(hours=2))
    invite()
    owner.click('#group-edit')
    expire_offline(owner)
    target.locator('#invites-list').get_by_text('拒绝').click()
    expect(target.locator('#invites-open')).to_be_hidden()
    print('offline invitation expiry with skewed clocks and open member controls OK', flush=True)

    invite()
    target.locator('#invites-list').get_by_text('接受邀请').click()
    expect(target.locator('#invites-dialog')).not_to_be_visible()
    expect(target.locator('#peer-name')).to_have_text('Secret team')
    expect(target.locator('#messages')).to_be_empty()
    expect(owner.locator('#invites-open')).not_to_be_visible()
    expect(owner.locator('#peer-fp')).to_contain_text('3 位')
    target.set_viewport_size({'width':1024, 'height':760})
    print('encrypted invitations, cancellation, decline and consent-gated history OK', flush=True)
