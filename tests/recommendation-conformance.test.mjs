import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { compareRecommendationBundles } from '../lib/recommendation-conformance.js';

// Synthetic cases verify the comparator, not YouTube's recommendation behavior.
function reference() {
  return {
    schemaVersion: 1,
    provenance: { kind: 'synthetic', implementation: 'test-reference-v1', recordedAt: '2026-09-07T12:00:00.000Z' },
    contract: {
      id: 'test-contract-v1', referenceVersion: 'test-model-v1', catalogVersion: 'test-catalog-v1',
      surfaces: ['home', 'watch-next'], outputDefinition: 'Ordered shelves, pagination, autoplay and controls',
    },
    coverage: { inputs: 'complete', state: 'complete' },
    trajectories: [{
      id: 'session-1', initialState: { watchHistory: [] },
      steps: [{
        id: 'step-1', surface: 'home', input: { actions: [], request: { page: 0 } },
        output: { shelves: [{ id: 'main', videos: ['AAAAAAAAAAA', 'BBBBBBBBBBB'] }], continuation: 'page-2', controls: { autoplay: false } },
        stateAfter: { watchHistory: [] },
      }, {
        id: 'step-2', surface: 'watch-next',
        input: { actions: [{ type: 'watch', videoId: 'AAAAAAAAAAA', seconds: 60 }], request: { videoId: 'AAAAAAAAAAA' } },
        output: { shelves: [{ id: 'next', videos: ['BBBBBBBBBBB'] }], continuation: null, controls: { autoplay: true } },
        stateAfter: { watchHistory: ['AAAAAAAAAAA'] },
      }],
    }],
  };
}

function pair() {
  const expected = reference();
  const actual = structuredClone(expected);
  actual.provenance.kind = 'local';
  actual.provenance.implementation = 'test-local-v1';
  actual.provenance.recordedAt = '2026-09-07T13:00:00.000Z';
  return [expected, actual];
}

describe('recorded recommendation conformance', () => {
  it('matches equivalent JSON objects without mutating input or asserting algorithm parity', () => {
    const [expected, actual] = pair();
    const output = actual.trajectories[0].steps[0].output;
    actual.trajectories[0].steps[0].output = { controls: output.controls, continuation: output.continuation, shelves: output.shelves };
    const before = JSON.stringify([expected, actual]);
    const report = compareRecommendationBundles(expected, actual);
    assert.equal(report.status, 'matched-recordings');
    assert.equal(report.exactYouTubeParity, 'not-established');
    assert.equal(report.matchingSteps, 2);
    assert.equal(report.matchingTrajectories, 1);
    assert.equal(report.totalDifferences, 0);
    assert.ok(report.limitations.some(value => /Synthetic/.test(value)));
    assert.equal(JSON.stringify([expected, actual]), before);
  });

  for (const [label, change] of [
    ['rank inversion', step => step.output.shelves[0].videos.reverse()],
    ['duplicate recommendation', step => step.output.shelves[0].videos.push('AAAAAAAAAAA')],
    ['missing video', step => step.output.shelves[0].videos.pop()],
    ['extra shelf', step => step.output.shelves.push({ id: 'extra', videos: [] })],
    ['missing continuation', step => { delete step.output.continuation; }],
    ['empty continuation instead of a token', step => { step.output.continuation = ''; }],
    ['changed control', step => { step.output.controls.autoplay = true; }],
    ['additional output field', step => { step.output.newField = true; }],
    ['different request', step => { step.input.request.page = 1; }],
    ['numeric coercion', step => { step.input.request.page = '0'; }],
    ['divergent state', step => { step.stateAfter.watchHistory.push('BBBBBBBBBBB'); }],
  ]) {
    it(`rejects ${label} and invalidates the rest of the trajectory`, () => {
      const [expected, actual] = pair();
      change(actual.trajectories[0].steps[0]);
      const report = compareRecommendationBundles(expected, actual);
      assert.equal(report.status, 'mismatched');
      assert.equal(report.matchingSteps, 0);
      assert.equal(report.matchingTrajectories, 0);
      assert.ok(report.totalDifferences > 0);
    });
  }

  it('counts a matching prefix while rejecting a later divergence', () => {
    const [expected, actual] = pair();
    actual.trajectories[0].steps[1].input.actions[0].seconds = 59.999;
    const report = compareRecommendationBundles(expected, actual);
    assert.equal(report.matchingSteps, 1);
    assert.equal(report.matchingTrajectories, 0);
    assert.equal(report.status, 'mismatched');
  });

  it('checks initial state, including when outputs match', () => {
    const [expected, actual] = pair();
    actual.trajectories[0].initialState.watchHistory = ['BBBBBBBBBBB'];
    assert.equal(compareRecommendationBundles(expected, actual).matchingSteps, 0);
  });

  it('distinguishes null, empty and missing continuation values', () => {
    for (const change of [
      output => { output.continuation = ''; },
      output => { delete output.continuation; },
    ]) {
      const [expected, actual] = pair();
      change(actual.trajectories[0].steps[1].output);
      const report = compareRecommendationBundles(expected, actual);
      assert.equal(report.status, 'mismatched');
      assert.equal(report.matchingSteps, 1);
    }
  });

  it('compares Shorts and rejects misleading provenance roles', () => {
    const [expected, actual] = pair();
    for (const bundle of [expected, actual]) {
      bundle.contract.surfaces = ['shorts'];
      for (const step of bundle.trajectories[0].steps) step.surface = 'shorts';
    }
    assert.equal(compareRecommendationBundles(expected, actual).status, 'matched-recordings');
    assert.throws(() => compareRecommendationBundles(actual, actual), /local output cannot serve/);
    assert.throws(() => compareRecommendationBundles(expected, expected), /candidate must be a local run/);
  });

  it('does not drop missing or extra trajectories from the denominator', () => {
    const [expected, actual] = pair();
    expected.trajectories.push({ ...structuredClone(expected.trajectories[0]), id: 'session-2' });
    const report = compareRecommendationBundles(expected, actual);
    assert.equal(report.referenceSteps, 4);
    assert.equal(report.candidateSteps, 2);
    assert.equal(report.referenceTrajectories, 2);
    assert.equal(report.status, 'mismatched');
    const reversed = compareRecommendationBundles(actualWithKind(actual, 'synthetic'), actualWithKind(expected, 'local'));
    assert.equal(reversed.status, 'mismatched');
    assert.ok(reversed.differences.some(item => item.kind === 'unexpected'));
  });

  it('requires the same contract, version, catalog and declared coverage', () => {
    for (const change of [
      bundle => { bundle.contract.referenceVersion = 'another-version'; },
      bundle => { bundle.contract.catalogVersion = 'another-catalog'; },
      bundle => { bundle.contract.outputDefinition = 'A different projection'; },
      bundle => { bundle.coverage.inputs = 'partial'; },
    ]) {
      const [expected, actual] = pair();
      change(actual);
      const report = compareRecommendationBundles(expected, actual);
      assert.equal(report.status, 'incomparable');
      assert.equal(report.matchingSteps, 0);
    }
  });

  it('labels unavailable inputs, state and versions even with perfectly matching recordings', () => {
    const [expected, actual] = pair();
    for (const bundle of [expected, actual]) {
      bundle.coverage = { inputs: 'partial', state: 'unobserved' };
      bundle.contract.referenceVersion = null;
      bundle.contract.catalogVersion = null;
      bundle.trajectories[0].initialState = null;
      for (const step of bundle.trajectories[0].steps) step.stateAfter = null;
    }
    const report = compareRecommendationBundles(expected, actual);
    assert.equal(report.status, 'matched-recordings');
    assert.equal(report.exactYouTubeParity, 'not-established');
    assert.ok(report.limitations.some(value => /not captured/.test(value)));
    assert.ok(report.limitations.some(value => /not observed/.test(value)));
    assert.ok(report.limitations.some(value => /production version is unknown/.test(value)));
  });

  it('caps diagnostic output while counting all mismatches, without exposing values', () => {
    const [expected, actual] = pair();
    expected.trajectories[0].steps[0].output.secret = Array(120).fill('private-reference-value');
    actual.trajectories[0].steps[0].output.secret = Array(120).fill('private-candidate-value');
    const report = compareRecommendationBundles(expected, actual);
    assert.equal(report.totalDifferences, 120);
    assert.equal(report.differences.length, 100);
    assert.equal(report.differencesTruncated, true);
    assert.ok(!JSON.stringify(report).includes('private-reference-value'));
    assert.ok(!JSON.stringify(report).includes('private-candidate-value'));
  });

  it('compares prototype-named keys and escapes JSON pointer paths', () => {
    const [expected, actual] = pair();
    expected.trajectories[0].steps[0].output = JSON.parse('{"__proto__":1,"a/b~c":2}');
    actual.trajectories[0].steps[0].output = JSON.parse('{"__proto__":2,"a/b~c":3}');
    const report = compareRecommendationBundles(expected, actual);
    assert.equal(report.totalDifferences, 2);
    assert.ok(report.differences.some(item => item.path.endsWith('/a~1b~0c')));
  });

  for (const [label, change] of [
    ['unknown version', bundle => { bundle.schemaVersion = 2; }],
    ['empty evidence', bundle => { bundle.trajectories = []; }],
    ['empty trajectory', bundle => { bundle.trajectories[0].steps = []; }],
    ['empty output', bundle => { bundle.trajectories[0].steps[0].output = {}; }],
    ['duplicate step IDs', bundle => { bundle.trajectories[0].steps[1].id = 'step-1'; }],
    ['duplicate trajectory IDs', bundle => { bundle.trajectories.push(structuredClone(bundle.trajectories[0])); }],
    ['declared but untested surface', bundle => { bundle.contract.surfaces.push('shorts'); }],
    ['unknown field', bundle => { bundle.hiddenContract = true; }],
    ['invalid timestamp', bundle => { bundle.provenance.recordedAt = '2026-02-30T12:00:00.000Z'; }],
    ['missing complete state', bundle => { bundle.trajectories[0].initialState = null; }],
    ['nonfinite number', bundle => { bundle.trajectories[0].steps[0].input.number = Infinity; }],
    ['undefined value', bundle => { bundle.trajectories[0].steps[0].input.missing = undefined; }],
    ['cyclic JSON', bundle => { const input = bundle.trajectories[0].steps[0].input; input.self = input; }],
  ]) {
    it(`rejects invalid evidence: ${label}`, () => {
      const [expected, actual] = pair();
      change(expected);
      assert.throws(() => compareRecommendationBundles(expected, actual), /Invalid recommendation bundle/);
    });
  }
});

function actualWithKind(bundle, kind) {
  const result = structuredClone(bundle);
  result.provenance.kind = kind;
  return result;
}

describe('recommendation conformance CLI', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'recommendation-conformance-test-'));
  after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/recommendation-conformance.ts', import.meta.url));
  const run = args => spawnSync(process.execPath, ['--import', 'tsx', script, ...args], { encoding: 'utf8', timeout: 10_000 });

  it('explains missing reference data and exits unsuccessfully', () => {
    const result = run([]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no production YouTube reference is bundled/);
  });

  it('provides help without requiring artifacts', () => {
    const result = run(['--help']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /never establishes exact YouTube algorithm parity/);
  });

  it('compares supplied files with reproducible hashes and useful exit codes', async () => {
    const [expected, actual] = pair();
    const referencePath = join(directory, 'reference.json');
    const candidatePath = join(directory, 'candidate.json');
    const referenceJson = JSON.stringify(expected);
    await writeFile(referencePath, referenceJson);
    await writeFile(candidatePath, JSON.stringify(actual));
    const args = ['--reference', referencePath, '--candidate', candidatePath];
    const equal = run(args);
    assert.equal(equal.status, 0, equal.stderr);
    assert.equal(JSON.parse(equal.stdout).artifacts.referenceSha256, createHash('sha256').update(referenceJson).digest('hex'));
    actual.trajectories[0].steps[0].output.shelves[0].videos.reverse();
    await writeFile(candidatePath, JSON.stringify(actual));
    assert.equal(run(args).status, 1);
    actual.contract.catalogVersion = 'other';
    await writeFile(candidatePath, JSON.stringify(actual));
    assert.equal(run(args).status, 2);
  });

  it('does not disclose malformed JSON contents in diagnostics', async () => {
    const badPath = join(directory, 'invalid.json');
    await writeFile(badPath, '{"private-history-secret": invalid}');
    const result = run(['--reference', badPath, '--candidate', badPath]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /valid UTF-8 JSON/);
    assert.doesNotMatch(result.stderr, /private-history-secret/);
  });

  it('rejects oversized inputs before parsing', async () => {
    const largePath = join(directory, 'large.json');
    await writeFile(largePath, Buffer.alloc(16 * 1024 * 1024 + 1, 32));
    const result = run(['--reference', largePath, '--candidate', largePath]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /16 MiB/);
  });
});
