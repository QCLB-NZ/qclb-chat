"""Use Chromium's real Web Crypto, Web Locks and IndexedDB in a fresh context."""


def test_upload_store(browser, base):
    page = browser.new_page()
    errors = []
    page.on('pageerror', lambda err: errors.append(err.name))
    page.goto(base)
    try:
        page.evaluate("""async () => {
          const { localUploads, uploadPreference } = await import('/upload-store.js');
          const { prepareFile } = await import('/file-parts.js');
          const Q = await import('/qcrypto.js');
          const identity = await Q.generateIdentity();
          const assert = (condition, why) => { if (!condition) throw Error(why); };
          const signal = new AbortController().signal;
          const warnings = [];
          const store = (user='one', pair=identity) => localUploads({
            user, identity:pair, expired:()=>{}, warn:message=>warnings.push(message),
          });
          const original = new Blob(['private file bytes', new Uint8Array(530000)]);
          async function job(from='one') {
            const id = crypto.randomUUID();
            const prepared = await prepareFile({ from, clientId:id, signal, file:original });
            return { id, from, name:'private-peer', text:'private caption', token:'not-a-saved-token',
              file:{ name:'private-file.bin', type:'application/octet-stream', size:original.size },
              keys:{ one:'public key one' }, prepared };
          }
          async function inspect(modify) {
            const db = await new Promise(resolve => {
              const r = indexedDB.open('qclb-uploads-v1');
              r.onsuccess = () => resolve(r.result);
            });
            const tx = db.transaction(['records','ciphertext'], 'readwrite');
            const files = tx.objectStore('ciphertext'), records = tx.objectStore('records');
            const all = records.getAll(), data = files.getAll();
            if (modify) all.onsuccess = () => modify(records, files, all.result);
            await new Promise((resolve, reject) => { tx.oncomplete=resolve; tx.onabort=reject; });
            db.close();
            return [all.result, data.result];
          }

          const first = store(), second = store(), other = store('two');
          const a = await job(), b = await job(), c = await job();
          assert(!first.enabled() && !await first.save(a, signal), 'must opt in');
          await first.enable();
          await other.enable();
          assert(await first.save(a, signal), 'initial save');
          a.uploadId = crypto.randomUUID();
          a.body = { to:a.name, clientId:a.id, file:a.uploadId, ct:'existing ciphertext' };
          assert(await first.checkpoint(a), 'save the final request for an exact retry');
          assert(await first.save(b, signal) && !await first.save(c, signal), 'bounded pending count');
          let [records, blobs] = await inspect();
          assert(records.length === 2 && blobs.length === 2, 'atomic pairs');
          for (const value of ['private-peer', 'private caption', 'private-file.bin',
                    'existing ciphertext', a.prepared.keys.key, 'not-a-saved-token']) {
            assert(!JSON.stringify(records).includes(value), 'sealed metadata');
          }
          for (const blob of blobs) {
            assert(blob.size === original.size + 16 && blob.type === '', 'opaque ciphertext');
            assert(!((await blob.slice(0,50).text()).includes('private file bytes')), 'no plaintext bytes');
          }
          const row = records.find(r => r.id === a.id);
          assert(first.expiresAt(a.id) === row.until && second.expiresAt(a.id) === null,
            'show only the current owner’s actual expiry');
          const data = await Q.openUpload(identity, 'one', row.scope, a.id, row.box);
          assert(!('token' in data) && !('privateKey' in data), 'only approved fields');
          const contexts = await Promise.allSettled([
              Q.openUpload(identity, 'two', row.scope, a.id, row.box),
              Q.openUpload(identity, 'one', row.scope, c.id, row.box),
              Q.openUpload(identity, 'one', crypto.randomUUID(), a.id, row.box),
              Q.openSnapshot(identity, 'one', row.box),
          ]);
          assert(contexts.every(r => r.status === 'rejected'), 'distinct context');
          let found = [];
          const accept = task => { found.push(task); return true; };
          await Promise.all([second.restore(accept), other.restore(accept)]);
          assert(found.length === 0 && !warnings.length, 'lock and account isolation');
          await first.forget(b.id);
          first.close();
          await second.restore(accept);
          assert(second.expiresAt(a.id) === row.until, 'restoring cannot renew a saved copy');
          assert(found.length === 1 && found[0].id === a.id &&
            found[0].body.ct === a.body.ct && found[0].prepared.keys.key === a.prepared.keys.key,
            'complete recovery after owner goes away');
          await second.forget(a.id);
          assert((await inspect()).every(v => !v.length), 'deleting also releases the blob');

          const add = IDBObjectStore.prototype.add;
          IDBObjectStore.prototype.add = function(...args) {
            if (this.name === 'records') throw new DOMException('full','QuotaExceededError');
            return add.apply(this,args);
          };
          try {
            assert(await second.save(c, signal).then(() => false, e => e.name === 'QuotaExceededError'),
              'quota error reported');
          } finally { IDBObjectStore.prototype.add = add; }
          assert((await inspect()).every(v => !v.length), 'failed transaction leaves no blob');
          assert(await second.save(c, signal), 'save after quota error');
          second.close();
          await inspect((_, files) => files.put(new Blob([new Uint8Array(c.prepared.blob.size)]), c.id));
          const third = store();
          await third.restore(accept);
          assert(warnings.length === 1 && found.length === 1, 'damaged bytes not offered');
          assert((await inspect()).every(v => !v.length), 'drop damaged copy');
          assert(await third.save(c, signal), 'save before expiry');
          third.close();
          const now = Date.now;
          Date.now = () => now() + 3600001;
          const final = store();
          try { await final.restore(accept); } finally { Date.now = now; }
          assert(found.length === 1 && (await inspect()).every(v => !v.length), 'expired rows removed');
          const expired = [];
          const hidden = localUploads({ user:'one', identity, expired:id => expired.push(id), warn:message => warnings.push(message) });
          assert(await hidden.save(c, signal), 'save before freezing the tab');
          const deadline = hidden.expiresAt(c.id);
          try {
            Date.now = () => deadline - 1;
            hidden.expireDue();
            assert(hidden.owns(c.id) && !expired.length, 'valid until the final millisecond');
            Date.now = () => deadline;
            hidden.expireDue();
            hidden.expireDue();
            assert(expired.length === 1 && expired[0] === c.id && hidden.expiresAt(c.id) === null,
              'foreground wake expires exactly once without a timer tick');
          } finally { Date.now = now; }
          assert((await inspect()).every(v => !v.length), 'wake removes expired ciphertext and metadata');
          hidden.close();
          await final.save(a, signal);
          final.close();
          const changed = store('one', await Q.generateIdentity());
          await changed.restore(accept);
          changed.close();
          assert(found.length === 1 && warnings.length === 2 &&
            (await inspect()).every(v => !v.length), 'old identity cannot restore');
          const latest = store();
          await latest.save(b, signal);
          const late = latest.checkpoint(b);
          await latest.clear();
          assert(!await late && !localStorage.getItem(uploadPreference('one')), 'clear cancels stale writes');
          assert(other.enabled() && (await inspect()).every(v => !v.length), 'clear stays local to one account');
          latest.close();
          // Losing access to IndexedDB halfway through opt-out must not lose
          // the scope, re-enable saving, or offer the old file on the next login.
          const interrupted = store();
          await interrupted.enable();
          const isolated = await job('two');
          assert(await other.save(isolated, signal), 'keep a separate account active');
          assert(await interrupted.save(a, signal), 'fixture before interrupted deletion');
          const remove = IDBObjectStore.prototype.delete;
          try {
            IDBObjectStore.prototype.delete = function(...args) {
              if (this.name === 'ciphertext') throw new DOMException('unavailable', 'UnknownError');
              return remove.apply(this, args);
            };
            assert(await interrupted.clear().then(() => false, () => true), 'report failed clear');
            assert(!interrupted.enabled() && !!localStorage.getItem(uploadPreference('one')),
              'opt-out keeps a retryable cleanup marker');
            assert((await inspect()).every(v => v.length === 2), 'failed clear rolls back both stores');
            assert(await interrupted.enable().then(() => false, () => true), 'cannot overwrite pending deletion');
            assert(!await interrupted.save(b, signal), 'cannot save while clearing');
          } finally { IDBObjectStore.prototype.delete = remove; }
          interrupted.close();
          const login = store();
          await login.restore(accept);
          const [left, ciphertext] = await inspect();
          assert(!login.enabled() && !localStorage.getItem(uploadPreference('one')) &&
            found.length === 1 && left.length === 1 && left[0].id === isolated.id && ciphertext.length === 1 &&
            other.owns(isolated.id), 'next login retries cleanup only for this account');
          await other.clear();
          assert((await inspect()).every(v => !v.length), 'other account can clear its own copy');
          login.close();
          other.close();
        }""")
    finally:
        page.close()
    assert not errors, errors
    print('Encrypted upload storage, account isolation, expiry, locking, quota rollback and deletion retry OK', flush=True)
