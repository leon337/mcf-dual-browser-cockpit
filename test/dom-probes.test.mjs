import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInjectedScript } from '../src/main/dom-probes/inject.mjs';
import {
  buildComposerPresenceProbe,
  buildComposerReadinessProbe,
  buildDraftCleanupProbe,
  buildInsertVerificationProbe,
  buildSendActionProbe,
  buildPostSendCheckProbe,
} from '../src/main/dom-probes/composer.mjs';

test('buildInjectedScript serializes dependencies, markers and arguments safely', () => {
  function double(n) { return n * 2; }
  const script = buildInjectedScript(
    ({ value }) => double(value) + 1,
    { value: 21 },
    { deps: [double], markers: ['MCF_TEST_PROBE'] },
  );
  assert.ok(script.includes('const MCF_TEST_PROBE = true;'));
  const result = new Function(`return ${script}`)();
  assert.equal(result, 43);
});

test('composer probe builders emit valid JS with expected contract markers', () => {
  const probes = [
    buildComposerPresenceProbe(),
    buildComposerReadinessProbe(),
    buildDraftCleanupProbe(),
    buildInsertVerificationProbe('hello "quoted" \n line'),
    buildSendActionProbe({ blockOnActiveGeneration: true }),
    buildSendActionProbe({ blockOnActiveGeneration: false }),
    buildPostSendCheckProbe('MCF_MISSION_TEST'),
  ];
  for (const probe of probes) {
    assert.doesNotThrow(() => new Function(`return (${probe})`));
  }
  assert.ok(buildComposerReadinessProbe().includes('MCF_MESSAGE_COMPOSER_READINESS'));
  assert.ok(buildDraftCleanupProbe().includes('MCF_DRAFT_CLEANUP'));
  assert.ok(buildInsertVerificationProbe('abc').includes('MCF_MESSAGE_INSERT_VERIFICATION'));
});
