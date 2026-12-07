/**
 * Compare recorded recommendation behavior. A finite trace comparison never
 * certifies equivalence to YouTube's complete production algorithm.
 * This module has no database, network, clock, or recommendation dependencies.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
type Surface = 'home' | 'watch-next' | 'shorts';

interface Step {
  id: string;
  surface: Surface;
  input: JsonObject;
  output: JsonObject;
  stateAfter: JsonObject | null;
}

interface Bundle {
  schemaVersion: 1;
  provenance: {
    kind: 'youtube-observation' | 'production-reference' | 'local' | 'synthetic';
    implementation: string;
    recordedAt: string;
  };
  contract: {
    id: string;
    referenceVersion: string | null;
    catalogVersion: string | null;
    surfaces: Surface[];
    outputDefinition: string;
  };
  coverage: { inputs: 'complete' | 'partial'; state: 'complete' | 'unobserved' };
  trajectories: Array<{ id: string; initialState: JsonObject | null; steps: Step[] }>;
}

interface Difference {
  path: string;
  kind: 'missing' | 'unexpected' | 'value' | 'type' | 'length';
}

const MAX_DEPTH = 48;
const MAX_STEPS = 20_000;
const MAX_DIFFERENCES = 100;
const SURFACES = ['home', 'watch-next', 'shorts'];
const pointer = (part: string | number) => String(part).replaceAll('~', '~0').replaceAll('/', '~1');

function invalid(path: string, message: string): never {
  throw new Error(`Invalid recommendation bundle at ${path}: ${message}`);
}

function object(value: unknown, path: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid(path, 'expected a JSON object');
  }
}

function keys(value: Record<string, unknown>, expected: string[], path: string) {
  if (Object.keys(value).length !== expected.length
      || expected.some(key => !Object.hasOwn(value, key))) {
    invalid(path, `expected exactly these fields: ${expected.join(', ')}`);
  }
}

function text(value: unknown, path: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    invalid(path, 'expected a nonempty string of at most 500 characters');
  }
}

function choice(value: unknown, values: readonly string[], path: string) {
  if (typeof value !== 'string' || !values.includes(value)) invalid(path, `expected one of ${values.join(', ')}`);
}

function json(value: unknown, path: string, depth = 0): asserts value is Json {
  if (depth > MAX_DEPTH) invalid(path, 'JSON nesting is too deep or cyclic');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) invalid(path, 'sparse arrays are not JSON');
      json(value[i], `${path}/${i}`, depth + 1);
    }
    return;
  }
  object(value, path);
  for (const [key, item] of Object.entries(value)) json(item, `${path}/${pointer(key)}`, depth + 1);
}

function payload(value: unknown, path: string): asserts value is JsonObject {
  object(value, path);
  if (Object.keys(value).length === 0) invalid(path, 'an empty object cannot describe captured behavior');
  json(value, path);
}

function state(value: unknown, complete: boolean, path: string) {
  if (complete) {
    object(value, path);
    json(value, path);
  } else if (value !== null) {
    invalid(path, 'unobserved state must be null');
  }
}

function parseBundle(value: unknown, label: string): Bundle {
  const root = `/${label}`;
  object(value, root);
  keys(value, ['schemaVersion', 'provenance', 'contract', 'coverage', 'trajectories'], root);
  if (value.schemaVersion !== 1) invalid(`${root}/schemaVersion`, 'unsupported schema version');
  const provenance = value.provenance;
  object(provenance, `${root}/provenance`);
  keys(provenance, ['kind', 'implementation', 'recordedAt'], `${root}/provenance`);
  choice(provenance.kind, ['youtube-observation', 'production-reference', 'local', 'synthetic'], `${root}/provenance/kind`);
  text(provenance.implementation, `${root}/provenance/implementation`);
  text(provenance.recordedAt, `${root}/provenance/recordedAt`);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(provenance.recordedAt)
      || !Number.isFinite(Date.parse(provenance.recordedAt))
      || new Date(provenance.recordedAt).toISOString() !== provenance.recordedAt) {
    invalid(`${root}/provenance/recordedAt`, 'expected a valid UTC timestamp, YYYY-MM-DDTHH:mm:ss.sssZ');
  }
  const contract = value.contract;
  object(contract, `${root}/contract`);
  keys(contract, ['id', 'referenceVersion', 'catalogVersion', 'surfaces', 'outputDefinition'], `${root}/contract`);
  text(contract.id, `${root}/contract/id`);
  text(contract.outputDefinition, `${root}/contract/outputDefinition`);
  for (const field of ['referenceVersion', 'catalogVersion']) {
    if (contract[field] !== null) text(contract[field], `${root}/contract/${field}`);
  }
  if (!Array.isArray(contract.surfaces) || contract.surfaces.length === 0
      || contract.surfaces.length > SURFACES.length) invalid(`${root}/contract/surfaces`, 'expected supported surfaces');
  for (const surface of contract.surfaces) choice(surface, SURFACES, `${root}/contract/surfaces`);
  if (new Set(contract.surfaces).size !== contract.surfaces.length) invalid(`${root}/contract/surfaces`, 'duplicate surface');
  const coverage = value.coverage;
  object(coverage, `${root}/coverage`);
  keys(coverage, ['inputs', 'state'], `${root}/coverage`);
  choice(coverage.inputs, ['complete', 'partial'], `${root}/coverage/inputs`);
  choice(coverage.state, ['complete', 'unobserved'], `${root}/coverage/state`);
  const trajectories = value.trajectories;
  if (!Array.isArray(trajectories) || trajectories.length === 0 || trajectories.length > MAX_STEPS) {
    invalid(`${root}/trajectories`, 'expected a nonempty, bounded trajectory array');
  }
  const trajectoryIds = new Set<string>();
  const representedSurfaces = new Set<string>();
  let stepCount = 0;
  for (const [index, trajectory] of trajectories.entries()) {
    const path = `${root}/trajectories/${index}`;
    object(trajectory, path);
    keys(trajectory, ['id', 'initialState', 'steps'], path);
    text(trajectory.id, `${path}/id`);
    if (trajectoryIds.has(trajectory.id)) invalid(`${path}/id`, 'duplicate trajectory ID');
    trajectoryIds.add(trajectory.id);
    state(trajectory.initialState, coverage.state === 'complete', `${path}/initialState`);
    if (!Array.isArray(trajectory.steps) || trajectory.steps.length === 0) invalid(`${path}/steps`, 'expected at least one step');
    stepCount += trajectory.steps.length;
    if (stepCount > MAX_STEPS) invalid(`${path}/steps`, `bundle exceeds ${MAX_STEPS} steps`);
    const stepIds = new Set<string>();
    for (const [stepIndex, step] of trajectory.steps.entries()) {
      const stepPath = `${path}/steps/${stepIndex}`;
      object(step, stepPath);
      keys(step, ['id', 'surface', 'input', 'output', 'stateAfter'], stepPath);
      text(step.id, `${stepPath}/id`);
      if (stepIds.has(step.id)) invalid(`${stepPath}/id`, 'duplicate step ID');
      stepIds.add(step.id);
      choice(step.surface, contract.surfaces as string[], `${stepPath}/surface`);
      representedSurfaces.add(step.surface as string);
      payload(step.input, `${stepPath}/input`);
      payload(step.output, `${stepPath}/output`);
      state(step.stateAfter, coverage.state === 'complete', `${stepPath}/stateAfter`);
    }
  }
  if (contract.surfaces.some(surface => !representedSurfaces.has(surface))) {
    invalid(`${root}/contract/surfaces`, 'each declared surface needs an observed step');
  }
  return value as unknown as Bundle;
}

/** Object key order is immaterial; arrays, absent keys, nulls and numbers are exact. */
function compareJson(left: Json, right: Json, path: string, record?: (difference: Difference) => void): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== typeof right
      || Array.isArray(left) !== Array.isArray(right)) {
    record?.({ path, kind: 'type' });
    return false;
  }
  if (typeof left !== 'object' || typeof right !== 'object') {
    record?.({ path, kind: 'value' });
    return false;
  }
  let matches = true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) { record?.({ path, kind: 'length' }); matches = false; }
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const itemPath = `${path}/${i}`;
      if (i >= left.length) { record?.({ path: itemPath, kind: 'unexpected' }); matches = false; }
      else if (i >= right.length) { record?.({ path: itemPath, kind: 'missing' }); matches = false; }
      else if (!compareJson(left[i], right[i], itemPath, record)) matches = false;
    }
    return matches;
  }
  const expected = left as JsonObject;
  const actual = right as JsonObject;
  for (const key of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    const itemPath = `${path}/${pointer(key)}`;
    if (!Object.hasOwn(actual, key)) { record?.({ path: itemPath, kind: 'missing' }); matches = false; }
    else if (!Object.hasOwn(expected, key)) { record?.({ path: itemPath, kind: 'unexpected' }); matches = false; }
    else if (!compareJson(expected[key], actual[key], itemPath, record)) matches = false;
  }
  return matches;
}

export function compareRecommendationBundles(referenceValue: unknown, candidateValue: unknown) {
  const reference = parseBundle(referenceValue, 'reference');
  const candidate = parseBundle(candidateValue, 'candidate');
  if (reference.provenance.kind === 'local') invalid('/reference/provenance/kind', 'local output cannot serve as a YouTube reference');
  if (candidate.provenance.kind !== 'local') invalid('/candidate/provenance/kind', 'candidate must be a local run');
  const differences: Difference[] = [];
  let totalDifferences = 0;
  const record = (difference: Difference) => {
    totalDifferences++;
    if (differences.length < MAX_DIFFERENCES) differences.push(difference);
  };
  const contractsMatch = compareJson(reference.contract, candidate.contract, '/contract', record);
  const coverageMatches = compareJson(reference.coverage, candidate.coverage, '/coverage', record);
  const comparable = contractsMatch && coverageMatches;
  let matchingSteps = 0;
  let matchingTrajectories = 0;
  const referenceSteps = reference.trajectories.reduce((sum, trajectory) => sum + trajectory.steps.length, 0);
  const candidateSteps = candidate.trajectories.reduce((sum, trajectory) => sum + trajectory.steps.length, 0);
  if (comparable) {
    compareJson(reference.trajectories as unknown as Json, candidate.trajectories as unknown as Json, '/trajectories', record);
    for (const [i, trajectory] of reference.trajectories.entries()) {
      const actual = candidate.trajectories[i];
      if (!actual || actual.id !== trajectory.id) continue;
      let prefixMatches = compareJson(trajectory.initialState, actual.initialState, '');
      for (const [j, step] of trajectory.steps.entries()) {
        const actualStep = actual.steps[j];
        const match = actualStep && compareJson(step as unknown as Json, actualStep as unknown as Json, '');
        // An earlier action/state divergence invalidates later trajectory matches.
        prefixMatches = prefixMatches && Boolean(match);
        if (prefixMatches) matchingSteps++;
      }
      if (prefixMatches && trajectory.steps.length === actual.steps.length) matchingTrajectories++;
    }
  }
  const limitations = ['Finite recorded comparisons do not establish exact YouTube algorithm parity.',
    'Provenance and completeness are supplied declarations; this tool does not authenticate them.'];
  if (reference.provenance.kind === 'synthetic') limitations.push('Synthetic reference: no evidence of real YouTube behavior.');
  if (reference.coverage.inputs === 'partial') limitations.push('Full decision inputs were not captured.');
  if (reference.coverage.state === 'unobserved') limitations.push('Internal state transitions were not observed or verified.');
  if (reference.contract.referenceVersion === null) limitations.push('YouTube production version is unknown.');
  if (reference.contract.catalogVersion === null) limitations.push('Catalog version is unknown.');
  return {
    schemaVersion: 1,
    status: !comparable ? 'incomparable' : totalDifferences ? 'mismatched' : 'matched-recordings',
    exactYouTubeParity: 'not-established',
    referenceKind: reference.provenance.kind,
    coverage: reference.coverage,
    referenceSteps,
    candidateSteps,
    matchingSteps,
    referenceTrajectories: reference.trajectories.length,
    candidateTrajectories: candidate.trajectories.length,
    matchingTrajectories,
    totalDifferences,
    differences,
    differencesTruncated: totalDifferences > differences.length,
    limitations,
  };
}
