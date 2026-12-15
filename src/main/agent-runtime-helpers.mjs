export const PANE_AGENT_RUNTIME_SCHEMA = 'mcf-pane-agent-runtime/v1';

export const PANES = Object.freeze(['chat', 'workspace']);
export const RECEIPT_LIMIT = 500;
export const LIVE_RESULT_TEXT_LIMIT = 64000;
export const DEFAULT_START_TIMEOUT_RECOVERY_MS = 6 * 60 * 1000;
export const DEFAULT_ACTIVITY_LEASE_MS = 90 * 1000;
export const DEFAULT_ASSISTANT_START_HARD_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_RESULT_HARD_TIMEOUT_MS = 45 * 60 * 1000;
export const DEFAULT_RECONCILIATION_STABILITY_MS = 3000;
export const DEFAULT_RECONCILIATION_PROBE_INTERVAL_MS = 500;

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function missionIntent(value, agentId) {
  const list = input => Array.isArray(input)
    ? input.map(item => String(item).trim()).filter(Boolean)
    : [];
  return {
    missionId: value?.missionId == null ? null : String(value.missionId),
    parentMissionId: value?.parentMissionId == null ? null : String(value.parentMissionId),
    required: value?.required !== false,
    agentId,
    objective: String(value?.objective || '').trim(),
    inputs: list(value?.inputs),
    constraints: list(value?.constraints),
    expectedOutputs: list(value?.expectedOutputs),
  };
}

export function initialState(instanceId, missionId) {
  return {
    schema: PANE_AGENT_RUNTIME_SCHEMA,
    version: 2,
    instanceId,
    missionId,
    bindings: {},
    missions: {},
    receipts: [],
    updatedAt: null,
  };
}

export function missionLiveView(record) {
  if (!record) return null;
  const resultText = record.result?.text == null ? null : String(record.result.text);
  const exposeResultBody = record.state === 'COMPLETED';
  return {
    envelopeId: record.envelopeId ?? null,
    missionId: record.missionId ?? null,
    parentMissionId: record.parentMissionId ?? null,
    required: record.required !== false,
    executionId: record.executionId ?? null,
    agentId: record.agentId ?? null,
    role: record.role ?? null,
    pane: record.pane ?? null,
    sessionId: record.sessionId ?? null,
    traceId: record.traceId ?? null,
    state: record.state ?? null,
    revision: record.revision ?? null,
    attemptNumber: record.attemptNumber ?? 1,
    retryOfEnvelopeId: record.retryOfEnvelopeId ?? null,
    reconciliationRequired: record.reconciliationRequired === true,
    reconciliationReason: record.reconciliationReason ?? null,
    reconciledAt: record.reconciledAt ?? null,
    cancellationRequested: record.cancellationRequested === true,
    cancellationRequestedAt: record.cancellationRequestedAt ?? null,
    cancellationRequestedBy: record.cancellationRequestedBy ?? null,
    cancellationOutcome: record.cancellationOutcome ?? null,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    lastError: record.lastError ?? null,
    result: record.result ? {
      conversationId: record.result.conversationId ?? null,
      assistantMessageId: record.result.assistantMessageId ?? null,
      linkedUserMessageId: record.result.linkedUserMessageId ?? null,
      resultSha256: record.result.resultSha256 ?? null,
      capturedAt: record.result.capturedAt ?? null,
      url: record.result.url ?? null,
      terminalProof: clone(record.result.terminalProof ?? null),
      text: exposeResultBody ? (resultText?.slice(0, LIVE_RESULT_TEXT_LIMIT) ?? null) : null,
      textTruncated: Boolean(
        exposeResultBody
        && resultText
        && resultText.length > LIVE_RESULT_TEXT_LIMIT
      ),
      bodyAvailable: exposeResultBody,
    } : null,
  };
}
