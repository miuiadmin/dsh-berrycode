import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function callPlan(host, actor, args) {
  return actor.agent && host.callTool
    ? host.callTool('berry_plan', args, actor)
    : host.callBerryTool('berry_plan', args, actor);
}

function parseResult(result) {
  const payload = typeof result.content === 'string' ? result.content : result.content?.[0]?.text;
  const value = JSON.parse(payload);
  assert.equal(value.ok, true, JSON.stringify(value));
  return value;
}

/** T2 demos explicitly cite their locked fixture and declare that review found no decisions. */
export async function reviewT2Fixture(host, actor, reference) {
  assert.ok(reference, 'T2 fixture requires a review evidence reference');
  const result = parseResult(await callPlan(host, actor, {
    action: 'preflight', evidence: [reference], blockingQuestions: [],
  }));
  assert.equal(result.clarification.status, 'closed');
  return result;
}

/** A binary decision returned by a demo's attested T3 preflight workflow. */
export function fixtureDecision(id, header, question, accept, alternative) {
  return {
    id, header, question, recommendedOptionId: 'accept',
    options: [
      { id: 'accept', label: accept, description: accept },
      { id: 'alternative', label: alternative, description: alternative },
    ],
  };
}

/** The isolated demo host stands in for DSH's native UI and sends its trusted session events. */
function emitNativeFixtureAnswer(host, actor, clarification, selections) {
  const { questions } = clarification.nativeRequest;
  assert.deepEqual(Object.keys(selections).sort(), clarification.questions.map(({ id }) => id).sort());
  const answers = questions.map(({ id, options }, index) => {
    const optionId = selections[clarification.questions[index].id];
    const selected = options.find(({ label }) => label.startsWith(optionId + '. '));
    assert.ok(selected, 'Fixture must explicitly select an offered option: ' + optionId);
    return { id, selected: [selected.label] };
  });
  const session = { id: actor.sessionId };
  const callId = 'demo-native-' + clarification.roundId;
  host.emit('session/event', session, {
    type: 'tool/call', seq: 10,
    data: { turn: 1, step: 1, callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }) },
  });
  host.emit('session/event', session, {
    type: 'tool/result', seq: 11, surfaceOp: 'append', sourceEventSeqs: [10],
    data: { turn: 1, step: 1, message: {
      role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false,
      content: [{ type: 'text', text: JSON.stringify({ answers }) }],
    } },
  });
}

/** Run the real T3 planning actions after installing the demo's workflow handler. */
export async function reviewT3Fixture(host, actor, selections = {}) {
  const selectionCount = Object.keys(selections).length;
  // Only demos modeling an explicit native user reply advertise the native tool.
  const disposeNativeTool = selectionCount ? host.ctx.tools.register({
    name: 'ask_user_question',
    execute() { throw new Error('The isolated native UI fixture emits session events directly'); },
  }) : undefined;
  try {
    const preflight = parseResult(await callPlan(host, actor, { action: 'preflight' }));
    if (selectionCount) {
      assert.equal(preflight.clarification.status, 'awaiting');
      assert.equal(preflight.canAskUser, true);
      emitNativeFixtureAnswer(host, actor, preflight.clarification, selections);
    } else {
      assert.equal(preflight.clarification.status, 'record', 'This demo declares an attested zero-blocker review');
    }
    const closed = parseResult(await callPlan(host, actor, { action: 'record_clarification' }));
    assert.equal(closed.clarification.status, 'closed');
    assert.equal(closed.clarification.clarityReqIds.length, selectionCount);
    return { preflight, clarificationReqId: closed.clarification.clarityReqIds[0] };
  } finally {
    disposeNativeTool?.();
  }
}

/** A separate attested zero-blocker review for an explicit amended objective. */
export async function reviewAmendedT3Fixture(host, actor, { id, summary, evidence }) {
  assert.ok(id && summary && evidence, 'An amended review needs an explicit scenario and evidence');
  const contents = readFileSync(resolve(actor.workspaceRoot ?? actor.agent.workspaceRoot, evidence), 'utf8');
  assert.ok(contents.trim(), 'Amendment evidence must exist in the isolated demo checkout');
  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', {
        type: 'tool/executed', agentId: id + '-reader-' + i, toolName: 'read', payload: { callId: id + '-read-' + i },
      });
    }
    return {
      id,
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: summary,
        blockingQuestions: [],
        autoResolvedDecisions: [{ topic: 'Reviewed amendment', decision: summary, evidence }],
      }),
    };
  });
  return reviewT3Fixture(host, actor);
}
