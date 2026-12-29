import assert from 'node:assert/strict';
import fs, { link, mkdtemp, readFile, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { saveLocalMedia } from '../server/providers/local-media-save.ts';
import { makeValidPng } from './fixtures/media.ts';

function batch(id: number) {
  const outputs = [id, id + 1].map(n => ({ buffer: makeValidPng(n), mimeType: 'image/png' }));
  return { modelId: 'local', providerId: 'local', outputs };
}

for (const rollback of [false, true]) {
  test(`same-process hard links across directories serialize ${rollback ? 'rollback' : 'publication'}`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const alias = await mkdtemp(join(dir, 'alias-'));
    const first = join(dir, 'take.png'), second = join(dir, 'take-2.png');
    const other = join(alias, 'take.png');
    const original = makeValidPng(0);
    await writeFile(first, original);
    await link(first, other);
    if (rollback) {
      t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === second) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
        await rename(from, to);
      });
    } else {
      await writeFile(second, original);
      await link(second, join(alias, 'take-2.png'));
    }

    const sample = await fs.open(first);
    const proto = Object.getPrototypeOf(sample);
    await sample.close();
    const { write } = proto;
    const a = batch(1), b = batch(3);
    let competitor: Promise<unknown> | undefined;
    t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
      // Start B after A's last guard, just before publishing PNG 2 or restoring PNG 1.
      // A serialized B needs A to resume before it can finish.
      if (!competitor && (rollback ? data.equals(original) : data === a.outputs[1].buffer)) {
        competitor = saveLocalMedia(b, other);
        await Promise.race([competitor, delay(100, undefined, { ref: false })]);
      }
      return write.call(this, data, ...args);
    });

    for (let i = 0; i < (rollback ? 1 : 10); i++) {
      competitor = undefined;
      const save = saveLocalMedia(a, first);
      if (rollback) await assert.rejects(save, { code: 'EIO' });
      else await save;
      assert.ok(competitor);
      await competitor;
      assert.deepEqual(await readFile(first), b.outputs[0].buffer);
      assert.deepEqual(await readFile(join(alias, 'take-2.png')), b.outputs[1].buffer);
    }
  });
}
