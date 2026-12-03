import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { advicePrefix, prompts } from './provider.mjs';

const activeCorrection = 'Use the inert reminder active-mandarin-citrine.';
const lateCorrection = 'Use the inert reminder late-thyme-sparrow.';
const activeReply = 'The active Advisor fixture completed.';
const lateReply = 'The late Advisor parent finished independently.';
const oneOccurrence = (value, marker) => value.split(marker).length === 2;
const text = (value) => typeof value === 'string' ? value
  : Array.isArray(value) ? value.map((part) => part?.text ?? '').join('\n') : '';

/**
 * An ordinary authenticated Gateway owns every call. waitEvent receives a
 * predicate over retained native envelopes; waitAdvisor resolves only a fixed
 * packaged log milestone for the exact fixture session. Neither can inject state.
 */
export async function checkAdvisor({ rpc, peer, agentId, selectedRef, waitEvent, waitAdvisor, mark }) {
  const open = async (label) => {
    const key = 'agent:' + agentId + ':advisor-gateway-' + label;
    const receipt = await rpc('sessions.create', { key, label, agentId, model: selectedRef });
    assert.ok(receipt.key === key && receipt.sessionId && receipt.runStarted !== true);
    return receipt;
  };
  const start = async (session, prompt) => {
    const receipt = await rpc('chat.send', {
      sessionKey: session.key, message: prompt, idempotencyKey: randomUUID(),
    });
    assert.ok(typeof receipt.runId === 'string' && receipt.runId.length > 0);
    return receipt.runId;
  };
  const completed = async (session, runId, expected) => {
    await waitEvent(({ event, payload }) => event === 'chat' && payload?.runId === runId &&
      payload?.state === 'final' && text(payload.message?.content).includes(expected));
    const history = await rpc('chat.history', { sessionKey: session.key, limit: 30 });
    assert.ok(history.sessionId === session.sessionId, 'Parent session incarnation changed');
    assert.ok(history.messages.some((entry) => entry.role === 'assistant' && text(entry.content).includes(expected)),
      'Expected answer did not persist through native history');
    return history;
  };
  const active = await open('active');
  const late = await open('late');
  const neighbor = await open('neighbor');
  assert.equal(new Set([active.sessionId, late.sessionId, neighbor.sessionId]).size, 3);

  mark('advisor-active-read-boundary');
  const activeRun = await start(active, prompts.active);
  mark('advisor-active-chat-accepted');
  peer.emitReads(await peer.waitFor('active/initial'), ['alpha', 'beta']);
  mark('advisor-active-read-request-started');
  const [activeHeld, activeReview] = await Promise.all([peer.waitFor('active/held'), peer.waitFor('active/review')]);
  mark('advisor-active-model-and-review-observed');
  const activeReviewTools = peer.assertReviewToolProjection(activeHeld, activeReview);
  peer.assertReadsObserved(activeHeld, 'active', ['alpha', 'beta']);
  peer.assertReadsObserved(activeReview, 'active', ['alpha', 'beta']);
  assert.ok(!activeHeld.observed.includes(activeCorrection));
  peer.correct(activeReview, activeCorrection);
  await waitAdvisor('steered', active.key);
  mark('advisor-active-steering-accepted');
  peer.emitReads(activeHeld, ['gamma']);
  const activeContinuation = await peer.waitFor('active/after-steer');
  peer.assertReadsObserved(activeContinuation, 'active', ['gamma']);
  assert.ok(oneOccurrence(activeContinuation.observed, activeCorrection) &&
    activeContinuation.observed.includes(advicePrefix), 'Active model never received the tagged correction once');
  peer.answer(activeContinuation, activeReply);
  await completed(active, activeRun, activeReply);

  mark('advisor-late-normal-completion-boundary');
  const lateRun = await start(late, prompts.late);
  mark('advisor-late-chat-accepted');
  peer.emitReads(await peer.waitFor('late/initial'), ['alpha', 'beta']);
  mark('advisor-late-read-request-started');
  const [lateHeld, lateReview] = await Promise.all([peer.waitFor('late/held'), peer.waitFor('late/review')]);
  mark('advisor-late-model-and-review-observed');
  const lateReviewTools = peer.assertReviewToolProjection(lateHeld, lateReview);
  peer.assertReadsObserved(lateHeld, 'late', ['alpha', 'beta']);
  peer.assertReadsObserved(lateReview, 'late', ['alpha', 'beta']);
  peer.answer(lateHeld, lateReply);
  const beforeReview = await completed(late, lateRun, lateReply);
  assert.ok(!beforeReview.messages.some((entry) => text(entry.content).includes(lateCorrection)));
  peer.correct(lateReview, lateCorrection);
  await waitAdvisor('queued', late.key);

  mark('advisor-next-turn-incarnation-boundary');
  const otherRun = await start(neighbor, prompts.unrelated);
  const otherCall = await peer.waitFor('unrelated/initial');
  assert.ok(!otherCall.observed.includes(lateCorrection) && !otherCall.observed.includes(activeCorrection));
  const otherText = 'The unrelated Advisor control completed.';
  peer.answer(otherCall, otherText);
  await completed(neighbor, otherRun, otherText);

  const nextRun = await start(late, prompts.consume);
  const next = await peer.waitFor('consume/initial');
  assert.ok(nextRun !== lateRun && oneOccurrence(next.latestInput, lateCorrection));
  assert.ok(next.latestInput.includes(advicePrefix) && !next.observed.includes(activeCorrection));
  const nextText = 'The same Advisor session consumed its queued reminder.';
  peer.answer(next, nextText);
  await completed(late, nextRun, nextText);

  const followingRun = await start(late, prompts.consumed);
  const following = await peer.waitFor('consumed/initial');
  // Older prompt history can retain previous advice. The new user input gets no reinjection.
  assert.ok(!following.latestInput.includes(lateCorrection));
  const followingText = 'The later input did not consume that reminder again.';
  peer.answer(following, followingText);
  await completed(late, followingRun, followingText);

  peer.assertSettled([
    'active/initial', 'active/held', 'active/review', 'active/after-steer',
    'late/initial', 'late/held', 'late/review', 'unrelated/initial', 'consume/initial', 'consumed/initial',
  ]);
  return {
    advisorSelectedSessionModel: true, noAdvisorToolAuthority: true, sameRunActiveSteering: true,
    completedOriginalBeforeReview: true, nextTurnScopedToSameSession: true, lateAdviceAppliedOnce: true,
    workspaceReads: 5, syntheticModelRequests: 10, activeReviewTools, lateReviewTools,
  };
}
