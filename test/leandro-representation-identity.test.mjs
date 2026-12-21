import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentBindingForPane,
  agentManifestForId,
  representationManifest,
  verifyLiveContractDigest,
  bindRepresentationPane,
} from '../src/main/agent-identity.mjs';

// Missão MCF #668 — identidade verificável da representação digital do Leandro.

test('leandro manifest is loaded in the identity registry with source and live digest policy', () => {
  const leandro = representationManifest();
  assert.equal(leandro.agentId, 'Leandro');
  assert.equal(leandro.role, 'Representação digital do Leandro Carlos');
  assert.equal(leandro.contractRef, 'docs/agentes/LEANDRO.md');
  // O contrato vive neste repo (cockpit); o MCF guarda missão/snapshot e
  // referencia — duplicar o contrato no MCF criaria duas fontes divergentes.
  assert.equal(leandro.sourceRepository, 'leon337/mcf-dual-browser-cockpit');
  assert.equal(leandro.sourcePolicy.liveDigestRequired, true);
  assert.equal(leandro.sourcePolicy.failClosedOnMismatch, true);
  assert.match(leandro.contractDigest, /^[a-f0-9]{64}$/);
  assert.equal(agentManifestForId('Leandro'), leandro);
  assert.equal(agentManifestForId('leandro'), leandro);
  assert.throws(() => agentManifestForId('inexistente'), /unknown_canonical_agent/);
});

test('representation does not occupy chat/workspace agent bindings', () => {
  assert.equal(agentBindingForPane('chat').agentId, 'Emily');
  assert.equal(agentBindingForPane('workspace').agentId, 'Sofia');
  assert.equal(representationManifest().pane, null);
});

test('live contract digest verifies against the real contract file', () => {
  const verified = verifyLiveContractDigest(representationManifest());
  assert.equal(verified.liveDigestVerified, true);
  assert.equal(
    verified.contractDigest,
    '2c70c0dadbe4c80581d86d201c89f536508525e448b8f99f050661f25acd6d63',
  );
});

test('live contract digest fails closed on tampered contract, missing digest or unreadable file', () => {
  const leandro = representationManifest();
  assert.throws(
    () => verifyLiveContractDigest(leandro, { readContract: () => '# contrato adulterado\n' }),
    /contract_digest_mismatch/,
  );
  assert.throws(
    () => verifyLiveContractDigest({ ...leandro, contractDigest: null }),
    /contract_digest_mismatch/,
  );
  assert.throws(
    () => verifyLiveContractDigest(leandro, {
      readContract: () => { throw new Error('ENOENT'); },
    }),
    /contract_digest_mismatch/,
  );
  assert.throws(
    () => verifyLiveContractDigest({
      ...leandro,
      sourcePolicy: { liveDigestRequired: false, failClosedOnMismatch: true },
    }),
    /contract_digest_mismatch/,
  );
});

test('pane binding is pending without a real representation pane and never binds by label', () => {
  const leandro = representationManifest();
  // Estado real medido em 2026-12-20 (mcf-msg list): nenhum painel Leandro.
  const realPanes = [
    { profileId: 'chat-main', agentId: 'chat' },
    { profileId: 'muse-emily', agentId: 'emily' },
    { profileId: 'mestre-mcf', agentId: 'mestre' },
    { profileId: 'vision-lab-web', agentId: 'atlas' },
  ];
  assert.deepEqual(bindRepresentationPane(leandro, realPanes), {
    status: 'pending_panel',
    profileId: null,
    mechanism: 'profileId',
  });
  // Label "Leandro" sem agentId correspondente não vincula.
  assert.equal(
    bindRepresentationPane(leandro, [{ profileId: 'x', label: 'Leandro' }]).status,
    'pending_panel',
  );
  assert.equal(bindRepresentationPane(leandro, []).status, 'pending_panel');
  assert.equal(bindRepresentationPane(leandro, null).status, 'pending_panel');
});

test('pane binding binds only by the real profileId of the representation pane', () => {
  const leandro = representationManifest();
  const bound = bindRepresentationPane(leandro, [
    { profileId: 'muse-emily', agentId: 'emily' },
    { profileId: 'leandro-representacao', agentId: 'Leandro' },
  ]);
  assert.deepEqual(bound, {
    status: 'bound',
    profileId: 'leandro-representacao',
    mechanism: 'profileId',
  });
});
