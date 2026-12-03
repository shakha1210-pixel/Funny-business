import type {
  AgentMessage,
  AgentRun,
  AgentRunEvent,
  AgentRunFailure,
} from "./agent-runtime-contract.js";

/**
 * Durable receipt for one accepted Agent Runtime submission.
 * The payload hash prevents an operation ID from being reused for different input.
 */
export interface AgentOperationReceipt {
  readonly operationId: string;
  readonly operationKind: "agent.run.submit";
  /** Host-computed fingerprint of the canonical submission payload. */
  readonly payloadHash: string;
  readonly runId: string;
  readonly userMessageId: string;
  /** Durable event sequence allocated in the same transaction as acceptance. */
  readonly eventSequence: number;
  readonly createdAt: number;
}

export interface AcceptAgentRunInput {
  readonly operationId: string;
  /** Host-computed fingerprint; the adapter persists and compares it on retries. */
  readonly payloadHash: string;
  readonly userMessage: AgentMessage;
  readonly run: AgentRun;
}

export interface AcceptedAgentRun {
  readonly run: AgentRun;
  readonly userMessage: AgentMessage;
  readonly receipt: AgentOperationReceipt;
  readonly queuedEvent: AgentRunEvent<{ readonly messageId: string }>;
  /** True when the operation ID resolved to an earlier committed acceptance. */
  readonly replayed: boolean;
}

export interface StartAgentRunInput {
  readonly runId: string;
  readonly startedAt: number;
  readonly providerId?: string;
  readonly modelId?: string;
}

export interface StartedAgentRun {
  readonly run: AgentRun;
  readonly startedEvent: AgentRunEvent;
}

export interface FinishAgentRunInput {
  readonly runId: string;
  readonly status: "completed" | "failed" | "cancelled" | "interrupted";
  readonly finishedAt: number;
  readonly failure?: AgentRunFailure;
  /** A terminal assistant message is committed atomically with a completed run only. */
  readonly assistantMessage?: AgentMessage;
}

export interface FinishedAgentRun {
  readonly run: AgentRun;
  readonly terminalEvent: AgentRunEvent;
  readonly assistantMessage?: AgentMessage;
}

/**
 * Transactional persistence boundary for the Agent Runtime.
 *
 * Implementations must make each mutating method atomic. In particular:
 * - acceptRun commits user message + queued run + operation receipt + queued event;
 * - startRun commits the running state + started event;
 * - finishRun commits terminal state + optional assistant message + terminal event.
 *
 * The adapter owns a globally monotonic durable event sequence across runs. It must not publish events itself.
 * The host publishes only the records returned after a successful commit.
 */
export interface AgentRuntimePersistence {
  acceptRun(input: AcceptAgentRunInput): Promise<AcceptedAgentRun>;

  startRun(input: StartAgentRunInput): Promise<StartedAgentRun>;

  finishRun(input: FinishAgentRunInput): Promise<FinishedAgentRun>;

  getRun(runId: string): Promise<AgentRun | null>;

  getOperationReceipt(operationId: string): Promise<AgentOperationReceipt | null>;

  listMessages(sessionId: string): Promise<readonly AgentMessage[]>;

  /** Returns events in ascending durable sequence; afterSequence is exclusive. */
  listEvents(runId: string, afterSequence?: number): Promise<readonly AgentRunEvent[]>;
}
