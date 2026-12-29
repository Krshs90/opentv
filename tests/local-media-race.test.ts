import assert from 'node:assert/strict';
import fs, { link, mkdtemp, readFile, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { saveLocalMedia } from '../server/providers/local-media-save.ts';
import { makeValidPng } from './fixtures/media.ts';

function batch(id: number) {
  const outputs = [id, id + 1].map(n => ({ buffer: makeValidPng(n), mimeType: 'image/png' }));
  return { modelId: 'local', providerId: 'local', outputs };
}

// Hold the directory until both outputs have taken their initial snapshots.
// Only the replacement inodes are shared with the competing batch.
async function queuedSave(t: TestContext, dir: string, save: () => Promise<unknown>, paths: string[]) {
  const blocker = join(dir, 'block.png');
  const stat = fs.stat;
  let queued: Promise<unknown> | undefined;
  const stage = t.mock.method(fs, 'mkdtemp', async (prefix: string) => {
    const ready = Promise.withResolvers<void>();
    let snapshots = 0;
    const observe = t.mock.method(fs, 'stat', async (path: string) => {
      const info = await stat(path);
      if (path === dir && ++snapshots === 2) setImmediate(ready.resolve);
      return info;
    });
    syncBuiltinESMExports();
    try {
      queued = save();
      await ready.promise;
    } finally {
      observe.mock.restore();
      stage.mock.restore();
      syncBuiltinESMExports();
    }
    for (const file of paths) {
      await rm(file);
      await link(join(dir, 'alias', basename(file)), file);
    }
    return mkdtemp(prefix);
  });
  syncBuiltinESMExports();
  await saveLocalMedia(batch(5), blocker);
  assert.ok(queued);
  await queued;
}

for (const [kind, scenario] of [
  ['hard links across directories', 'publication'],
  ['hard links across directories', 'rollback'],
  ['queued replacements', 'publication'],
  ['queued replacements', 'rollback'],
  ['file mounts', 'rollback'],
  ['directory aliases', 'publication'],
  ['directory aliases', 'new files'],
  ['directory aliases', 'rollback'],
]) {
  test(`same-process ${kind} serialize ${scenario}`, async t => {
    const queued = kind === 'queued replacements';
    const rollback = scenario === 'rollback';
    const fresh = scenario === 'new files';
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const alias = join(dir, 'alias');
    const first = join(dir, 'take.png'), second = join(dir, 'take-2.png');
    const other = join(alias, 'take.png');
    const original = makeValidPng(0);
    if (!fresh) await writeFile(first, original);
    if (!fresh && !rollback) await writeFile(second, original);
    if (kind === 'directory aliases') {
      // Simulate a bind mount: distinct real paths, same directory device and inode.
      await fs.symlink(dir, alias, 'junction');
      const resolve = fs.realpath;
      const mock = t.mock.method(fs, 'realpath', (path: string) => path === alias ? Promise.resolve(alias) : resolve(path));
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    } else {
      await fs.mkdir(alias);
      if (queued) {
        await writeFile(other, original);
        if (!rollback) await writeFile(join(alias, 'take-2.png'), original);
      } else {
        await link(first, other);
        if (!rollback) await link(second, join(alias, 'take-2.png'));
      }
      if (kind === 'file mounts') {
        // A bind mount of a single file shares its inode without increasing nlink.
        const lstat = fs.lstat;
        const mock = t.mock.method(fs, 'lstat', async (path: string) => {
          const info = await lstat(path);
          if (path === first || path === other) info.nlink = 1;
          return info;
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
    }

    const a = batch(1), b = batch(3);
    let competitor: Promise<unknown> | undefined;
    // Start B after A's last guard, just before publishing PNG 2 or restoring PNG 1.
    // A serialized B needs A to resume before it can finish.
    async function compete() {
      competitor = saveLocalMedia(b, other);
      await Promise.race([competitor, delay(100, undefined, { ref: false })]);
    }
    if (rollback || fresh) {
      const move = rename;
      const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === second) {
          if (rollback) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          await compete();
        }
        await move(from, to);
      });
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    if (!fresh) {
      const sample = await fs.open(first);
      const proto = Object.getPrototypeOf(sample);
      await sample.close();
      const { write } = proto;
      t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
        if (!competitor && (rollback ? data.equals(original) : data === a.outputs[1].buffer)) await compete();
        return write.call(this, data, ...args);
      });
    }

    for (let i = 0; i < (rollback || queued || kind === 'directory aliases' ? 1 : 10); i++) {
      competitor = undefined;
      const start = () => saveLocalMedia(a, first);
      const save = queued ? queuedSave(t, dir, start, rollback ? [first] : [first, second]) : start();
      if (rollback) await assert.rejects(save, { code: 'EIO' });
      else await save;
      assert.ok(competitor);
      await competitor;
      assert.deepEqual(await readFile(first), b.outputs[0].buffer);
      assert.deepEqual(await readFile(join(alias, 'take-2.png')), b.outputs[1].buffer);
    }
  });
}
