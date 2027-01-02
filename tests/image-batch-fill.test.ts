import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { setup } from './fixtures/media-retry.ts';

async function fixture(t: TestContext) {
  const delay = timers.setTimeout;
  const mock = t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const f = await setup(t, 'image', 4);
  const { args, store, project, reopen, choose } = f;
  const file = imageLedger(project.rootDir, args[1], args[2]);
  const batch = () => readImageBatches(file)[0];
  const restore = (data: ReturnType<typeof batch>) => {
    const db = new DatabaseSync(file);
    try { db.prepare('UPDATE batches SET data=?').run(JSON.stringify(data)); } finally { db.close(); }
  };
  const takes = async () => (await store.getCanvas(args[0], args[1])).nodes.find(n => n.id === args[2])!.data.takeHistory!;
  const run = async (action: 'recover' | 'fill') => reopen().runNode(...args, { mediaChoice: await choose(action) });
  const fill = async (remaining: number) => {
    const before = await takes();
    const requests = f.keys();
    if (remaining) {
      assert.equal((await f.view())?.state, 'partial');
      const result = await run('fill');
      assert.equal(result.node.data.outputAssets?.length, 4);
    } else {
      await assert.rejects(run('fill'));
    }
    assert.equal(f.keys().length, requests.length + remaining);
    const after = await takes();
    for (const [index, take] of before.entries()) {
      assert.equal(after[index].id, take.id);
      assert.deepEqual(after[index].outputAssets, take.outputAssets);
    }
  };
  return { ...f, batch, restore, takes, run, fill };
}

for (const outcome of ['failed', 'interrupted', 'saved', 'crash', 'legacy']) {
  test('Fill after a changed draft lookup (' + outcome + ')', async t => {
    const { args, store, state, reopen, run, fill, view, batch, restore, takes } = await fixture(t);
    state.onImageSubmitted = () => { state.imagePollUnauthorized = state.imageTasks === 2; };
    await assert.rejects(reopen().runNode(...args));
    state.onImageSubmitted = undefined;
    assert.equal((await takes()).length, 1);
    await store.updateNode(...args, { data: { prompt: 'changed' } });
    state.imagePollUnauthorized = outcome === 'interrupted';
    if (outcome === 'failed') state.imageTerminal = 'failed';
    if (outcome === 'failed' || outcome === 'interrupted') {
      await assert.rejects(run('recover'));
      assert.equal(batch().mismatchedRecovery, undefined);
      assert.equal(batch().items[1].status, outcome === 'failed' ? 'failed' : 'submitted');
    } else {
      let prepared: ReturnType<typeof batch> | undefined;
      state.onImagePoll = () => { prepared = batch(); };
      await run('recover');
      assert.equal(batch().mismatchedRecovery, true);
      assert.equal((await takes()).length, 2);
      if (outcome === 'crash') {
        assert.ok(prepared);
        restore(prepared);
      }
      if (outcome === 'legacy') {
        const row = batch();
        delete row.mismatchedRecovery;
        for (const item of row.items) delete item.inputFingerprint;
        restore(row);
      }
    }
    state.imagePollUnauthorized = false;
    state.imageTerminal = undefined;
    await store.updateNode(...args, { data: { prompt: 'original' } });
    if (outcome === 'interrupted') await run('recover');
    assert.equal(state.requests.length, 2);
    if (outcome === 'failed') return fill(3);
    if (outcome === 'interrupted') return fill(2);
    await fill(0);
    assert.equal((await view())?.state, 'changed');
  });
}

for (const scenario of ['removed', 'legacy removed', 'legacy unchanged', 'legacy blank', 'blank']) {
  test('manual storyboard image edit Fill with instructions ' + scenario, async t => {
    const { args, store, batch, restore, takes, fill, fault, clear, reopen, state } = await fixture(t);
    const [project, canvas, target] = args;
    state.imageEdits = true;
    const asset = await store.saveAssetBuffer(project, { filename: 'ref.png', kind: 'image', buffer: VALID_PNG_BUFFER });
    await store.updateNode(...args, { data: { mode: 'image-to-image', prompt: '', inputAssets: [asset] } });
    const { node } = await store.addNode(project, canvas, { type: 'script', data: {
      mode: 'manual', prompt: '', storyIdea: scenario.endsWith('blank') ? undefined : 'idea',
      scriptShots: [{ id: 'one', index: 1, title: 'Arrival', scene: 'station', visualPrompt: 'train', durationSec: 5 }],
    } });
    await store.connectNodes(project, canvas, { source: node.id, sourceHandle: 'out_text', target, targetHandle: 'prompt' });
    fault(1);
    await assert.rejects(reopen().runNode(...args));
    clear();
    assert.equal(state.requests.length, 2);
    assert.equal((await takes()).length, 1);
    assert.equal(state.requests[0].body.includes('station'), !scenario.endsWith('blank'));
    if (scenario.startsWith('legacy')) {
      const row = batch();
      delete row.storyboardFingerprint;
      for (const item of row.items) delete item.inputFingerprint;
      restore(row);
    }
    if (scenario.endsWith('removed')) {
      const current = await store.getCanvas(project, canvas);
      delete current.nodes.find(n => n.id === node.id)!.data.storyIdea;
      if (scenario.startsWith('legacy')) current.nodes.find(n => n.id === target)!.data.takeHistory![0].prompt = '';
      await store.updateCanvas(project, canvas, { nodes: current.nodes });
    }
    const uploads = state.uploadInits.length;
    await fill(scenario.endsWith('removed') ? 0 : 3);
    if (scenario.endsWith('removed')) assert.equal(state.uploadInits.length, uploads);
  });
}
