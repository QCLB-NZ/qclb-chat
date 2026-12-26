import test from 'node:test';
import assert from 'node:assert/strict';
import { applyReaction, canReact, counts, makeReaction } from '../public/reactions.js';

const target = () => ({ id:10, clientId:'m1', from:'alice', version:2 });

test('one reaction per member, even if an older acknowledgement follows a removal', () => {
  const m = target();
  const event = (id, from, emoji) => ({ id, from, reaction:makeReaction(m, from, emoji) });
  const first = event(11, 'bob', '👍');
  assert.ok(applyReaction(m, first));
  assert.ok(applyReaction(m, event(12, 'carol', '👍')));
  assert.deepEqual(counts(m).get('👍'), ['bob', 'carol']);
  assert.ok(applyReaction(m, event(13, 'bob', '😂')));
  const remove = event(14, 'bob', '😂');
  assert.equal(remove.reaction.emoji, '');
  assert.ok(applyReaction(m, remove));
  assert.ok(!applyReaction(m, first));
  assert.ok(!applyReaction(m, remove));
  assert.deepEqual([...counts(m)], [['👍', ['carol']]]);
});

test('only match a valid target in this conversation', () => {
  const m = target();
  const event = { id:11, from:'bob', reaction:makeReaction(m, 'bob', '👍') };
  for (const other of [undefined, { ...m, id:12 }, { ...m, clientId:'other' }, { ...m, from:'other' },
    { ...m, bad:true }, { ...m, recalled:true }]) {
    assert.ok(!applyReaction(other, event));
  }
  assert.ok(!applyReaction(m, { ...event, id:9 }));
  for (const change of [{ v:2 }, { emoji:'invalid' }, { emoji:null }]) {
    assert.ok(!applyReaction(m, { ...event, reaction:{ ...event.reaction, ...change } }));
  }
  assert.equal(counts(m).size, 0);
});

test('a new or rejoining group member must not receive a reference to older messages', () => {
  const m = target();
  const g = { members:['alice','bob'], version:3, joined:{alice:1,bob:2} };
  assert.ok(canReact(m));
  assert.ok(canReact(m, g));
  assert.ok(!canReact(m, { ...g, joined:{alice:1,bob:3} }));
  assert.ok(!canReact(m, { ...g, joined:undefined }));
  assert.ok(!canReact({ ...m, recalled:true }));
});
