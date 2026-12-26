import { createHmac } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { androidAlerts } from '../public/android-alerts.js';

const ticket = 'a1.' + 'n'.repeat(43);
const key = Buffer.alloc(32, 42);
const lease = { ticket, tagKey:key.toString('base64') };

function setup(issue = async () => lease) {
  const messages = [], revoked = [], handlers = {};
  const status = {}, toggle = {}, panel = { hidden:true };
  const port = { postMessage:raw => messages.push(JSON.parse(raw)) };
  const settings = new Map([['bob', { muted:true }], ['carol', { private:true }]]);
  const client = androidAlerts({ page:{ addEventListener:(type,fn) => handlers[type] = fn },
    status, toggle, panel, preferences:() => settings, signedIn:() => true, issue, revoke:t => revoked.push(t) });
  const connect = { data:'qclb-alerts-v1', ports:[port] };
  handlers.message({ ...connect, source:{} });
  assert.ok(panel.hidden);
  handlers.message(connect);
  assert.ok(!panel.hidden && !messages.length);
  return { send:(op, id = 1) => port.onmessage({ data:JSON.stringify({ op, id }) }), client,
    revoked, messages, settings, click:toggle.onclick, status };
}

test('Android alerts start only after permission and send opaque mute tags', async () => {
  const { click, send, messages, settings, client, revoked, status } = setup();
  click();
  assert.deepEqual(messages, [{ op:'permission', id:1 }]);
  await send('allowed');
  const tag = createHmac('sha256', key).update('bob').digest('base64url');
  assert.deepEqual(messages[1], { op:'start', id:1, ticket, muted:[tag] });
  await send('running');
  settings.delete('bob');
  await client.update();
  assert.deepEqual(messages[2], { op:'mute', id:1, muted:[] });
  await send('retry');
  assert.match(status.textContent, /重连/);
  await send('running');
  click();
  assert.equal(messages[3].op, 'stop');
  assert.equal(revoked.length, 0); // native lifecycle took ownership
  assert.ok(!/bob|carol|tagKey/.test(JSON.stringify(messages)));
});

test('Stop while issuing a ticket revokes the late result and ignores stale replies', async () => {
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const { click, send, messages, revoked, client, status } = setup(() => pending);
  click();
  const first = send('allowed');
  client.stop();
  click();
  resolve(lease);
  await first;
  await send('running', 1);
  assert.deepEqual(revoked, [ticket]);
  assert.deepEqual(messages.map(m => m.op), ['permission', 'stop', 'permission']);
  await send('denied', 2);
  assert.match(status.textContent, /权限/);
});

test('Android handles missing servers and failed startup without leaving a ticket active', async () => {
  const old = setup(async () => { throw Object.assign(new Error(), { status:404 }); });
  old.click();
  await old.send('allowed');
  assert.match(old.status.textContent, /尚未/);
  const app = setup();
  app.click();
  await app.send('allowed');
  await app.send('error');
  assert.deepEqual(app.revoked, [ticket]);
  assert.match(app.status.textContent, /未能/);
});
