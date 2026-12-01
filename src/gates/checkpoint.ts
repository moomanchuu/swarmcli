import type { BlackboardService } from '../db/blackboard.js';
import type { WorktreeVerificationResult } from './verifier.js';

export type CheckpointTrigger =
  | 'milestone_complete'
  | 'verification_failed'
  | 'review_changes_requested';

export type CheckpointDecision = 'passed' | 'retry' | 'escalated';

export interface CheckpointRoundRecord {
  round: number;
  maxRounds: number;
  trigger: CheckpointTrigger;
  agentName: string;
  verification: WorktreeVerificationResult | null;
  reviewStatus: 'approved' | 'changes_requested' | 'pending' | 'skipped';
  reviewFeedback: string | null;
  decision: CheckpointDecision;
  summary: string;
  escalationId?: number;
}

export interface EvaluateCheckpointInput {
  agentName: string;
  branch: string;
  verification: WorktreeVerificationResult | null;
  reviewStatus: 'approved' | 'changes_requested' | 'pending' | 'skipped';
  reviewFeedback?: string | null;
  round: number;
  maxRounds: number;
  blackboard?: BlackboardService;
}

function summarizeFailingVerification(verification: WorktreeVerificationResult): string {
  const failing = verification.steps.find((step) => !step.passed);
  if (!failing) {
    return verification.summary;
  }
  const outputTail = (failing.stderr || failing.stdout)
    .trim()
    .split('\n')
    .slice(-15)
    .join('\n');
  return outputTail
    ? `${verification.summary}\n${outputTail}`
    : verification.summary;
}

/**
 * Evaluates a milestone/verification/review checkpoint round against `maxRounds`,
 * posting learnings and escalating to the user when the convergence cap is reached.
 */
export function evaluateCheckpointGate(
  input: EvaluateCheckpointInput,
): CheckpointRoundRecord {
  const reviewFeedback = input.reviewFeedback?.trim() || null;

  if (input.verification && !input.verification.passed) {
    const failureDetail = summarizeFailingVerification(input.verification);

    if (input.blackboard) {
      input.blackboard.postLearning({
        agentId: input.agentName,
        category: 'warning',
        note: `Checkpoint round ${input.round}/${input.maxRounds} verification failed on ${input.branch}: ${input.verification.summary}`,
      });
    }

    if (input.round >= input.maxRounds) {
      let escalationId: number | undefined;
      if (input.blackboard) {
        const escalation = input.blackboard.escalateToUser({
          agentId: input.agentName,
          question: `Checkpoint convergence cap (${input.maxRounds} rounds) reached after verification failures on "${input.branch}". The worktree is preserved: fix it manually and re-run \`swarm verify\`, or discard it. Resolve this escalation to unblock \`swarm merge\`.`,
          context: failureDetail,
        });
        escalationId = escalation.id;
      }

      return {
        round: input.round,
        maxRounds: input.maxRounds,
        trigger: 'verification_failed',
        agentName: input.agentName,
        verification: input.verification,
        reviewStatus: input.reviewStatus,
        reviewFeedback,
        decision: 'escalated',
        summary: `Verification failed on round ${input.round}/${input.maxRounds}; escalated to user.`,
        ...(escalationId !== undefined ? { escalationId } : {}),
      };
    }

    return {
      round: input.round,
      maxRounds: input.maxRounds,
      trigger: 'verification_failed',
      agentName: input.agentName,
      verification: input.verification,
      reviewStatus: input.reviewStatus,
      reviewFeedback,
      decision: 'retry',
      summary: `Verification failed on round ${input.round}/${input.maxRounds}; retrying.`,
    };
  }

  if (input.reviewStatus === 'changes_requested') {
    if (input.round >= input.maxRounds) {
      let escalationId: number | undefined;
      if (input.blackboard) {
        const escalation = input.blackboard.escalateToUser({
          agentId: input.agentName,
          question: `Checkpoint convergence cap (${input.maxRounds} rounds) reached after review requested changes on "${input.branch}". The worktree is preserved: address the feedback manually and obtain an approval for the new patch, or discard it. Resolve this escalation to unblock \`swarm merge\`.`,
          context: reviewFeedback ?? undefined,
        });
        escalationId = escalation.id;
      }

      return {
        round: input.round,
        maxRounds: input.maxRounds,
        trigger: 'review_changes_requested',
        agentName: input.agentName,
        verification: input.verification,
        reviewStatus: input.reviewStatus,
        reviewFeedback,
        decision: 'escalated',
        summary: `Review requested changes at convergence cap (${input.round}/${input.maxRounds}); escalated to user.`,
        ...(escalationId !== undefined ? { escalationId } : {}),
      };
    }

    return {
      round: input.round,
      maxRounds: input.maxRounds,
      trigger: 'review_changes_requested',
      agentName: input.agentName,
      verification: input.verification,
      reviewStatus: input.reviewStatus,
      reviewFeedback,
      decision: 'retry',
      summary: `Review requested changes on round ${input.round}/${input.maxRounds}; retrying.`,
    };
  }

  if (input.reviewStatus === 'pending') {
    return {
      round: input.round,
      maxRounds: input.maxRounds,
      trigger: 'milestone_complete',
      agentName: input.agentName,
      verification: input.verification,
      reviewStatus: input.reviewStatus,
      reviewFeedback,
      decision: 'escalated',
      summary: `Review on "${input.branch}" is still pending; merge gated.`,
    };
  }

  return {
    round: input.round,
    maxRounds: input.maxRounds,
    trigger: 'milestone_complete',
    agentName: input.agentName,
    verification: input.verification,
    reviewStatus: input.reviewStatus,
    reviewFeedback,
    decision: 'passed',
    summary: `Checkpoint round ${input.round}/${input.maxRounds} passed.`,
  };
}

/**
 * Builds a concise retry prompt carrying only the failing verification tail
 * or reviewer feedback so the agent can repair the issue on the next round.
 */
export function buildCheckpointRetryPrompt(
  basePrompt: string,
  record: CheckpointRoundRecord,
): string {
  const sections: string[] = [
    basePrompt.trim(),
    `[Checkpoint Sync — Retry Round ${record.round + 1}/${record.maxRounds}]`,
  ];

  if (record.verification && !record.verification.passed) {
    sections.push(
      `Automated verification failed:\n${summarizeFailingVerification(record.verification)}`,
    );
  }

  if (record.reviewStatus === 'changes_requested' && record.reviewFeedback) {
    sections.push(`Reviewer feedback:\n${record.reviewFeedback}`);
  }

  sections.push(
    'Fix the issues in your current worktree without breaking existing behavior.',
  );

  return sections.join('\n\n');
}
