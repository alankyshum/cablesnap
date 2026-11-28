// BLD agent-chat: AC4 renew-on-reopen and AC5 idempotent approval/event retry.
import { act, renderHook, waitFor } from "@testing-library/react-native";
import type { AgentChatRow, AgentMessageRow } from "@/lib/db/schema";

const mockSnapshot = jest.fn(async (options: unknown) => { void options; return { schemaVersion: "1" }; });
const mockRenew = jest.fn(async (session: unknown, snapshot: unknown) => { void session; void snapshot; return { expiresAt: Date.now() + 86_400_000 }; });
const mockImport = jest.fn(async (value: unknown) => { void value; return "template-id"; });
const mockSend = jest.fn();
const mockSetOutcome = jest.fn();
const mockChat: AgentChatRow = {
  id: "chat-1", relay_session_id: "relay-1", owner_token: "", agent_url: "http://example/chat",
  prompt: "prompt", expires_at: Date.now() + 3_600_000, last_seq: 0, created_at: Date.now(),
};
let mockMessages: AgentMessageRow[] = [];

jest.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
jest.mock("@/components/ui/bna-toast", () => ({ useToast: () => ({ success: jest.fn(), error: jest.fn() }) }));
jest.mock("@/lib/agent-access-snapshot", () => ({ buildAgentChatSnapshot: (options: unknown) => mockSnapshot(options) }));
jest.mock("@/lib/agent-access-client", () => ({
  acknowledgeAgentChat: jest.fn(async () => undefined), createAgentChat: jest.fn(),
  pollAgentChat: jest.fn(async () => ({ expiresAt: mockChat.expires_at, messages: [] })),
  renewAgentChat: (session: unknown, snapshot: unknown) => mockRenew(session, snapshot),
  sendAgentChatMessage: (session: unknown, body: unknown) => mockSend(session, body),
}));
jest.mock("@/lib/agent-chat-credentials", () => ({ loadAgentChatCredential: jest.fn(async () => "owner"), saveAgentChatCredential: jest.fn() }));
jest.mock("@/lib/db/agent-chat", () => ({
  createLocalAgentChat: jest.fn(), latestLocalAgentChat: jest.fn(async () => mockChat),
  localAgentChats: jest.fn(async () => [mockChat]), localAgentMessages: jest.fn(async () => mockMessages),
  setAgentMessageOutcome: (...args: [string, "approved" | "rejected"]) => mockSetOutcome(...args),
  storeAgentMessages: jest.fn(async () => undefined), updateLocalAgentChat: jest.fn(async () => undefined),
}));
jest.mock("@/lib/db/agent-access", () => ({
  getAgentExerciseNames: jest.fn(async () => ({ "exercise-1": "Bench Press" })),
  importAgentTemplate: (value: unknown) => mockImport(value),
}));

import { useAgentChat } from "../../hooks/useAgentChat";

const proposal = {
  schemaVersion: "1" as const, kind: "template-proposal" as const,
  template: { name: "Progression", exercises: [{ exerciseId: "exercise-1", targetSets: 3, targetReps: "8-10", restSeconds: 90 }] },
};

beforeEach(() => {
  jest.clearAllMocks(); mockMessages = [];
  mockSetOutcome.mockImplementation(async (id: string, outcome: "approved" | "rejected") => {
    mockMessages = mockMessages.map((message) => message.id === id ? { ...message, outcome } : message);
  });
  mockSend.mockResolvedValue({ id: "event-1", seq: 1, role: "user", kind: "event", text: "event", createdAt: new Date().toISOString() });
});

test("BLD agent-chat AC4 selecting an unexpired chat renews and refreshes its snapshot", async () => {
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockRenew).toHaveBeenCalledTimes(1));
  mockRenew.mockClear();
  mockSnapshot.mockClear();
  await act(async () => { await result.current.selectChat(mockChat); });
  expect(mockSnapshot).toHaveBeenCalledTimes(1);
  expect(mockRenew).toHaveBeenCalledTimes(1);
  unmount();
});

test("BLD agent-chat AC5 approval stays approved after relay failure and retries event without duplicate import", async () => {
  mockMessages = [{
    id: "message-1", chat_id: mockChat.id, relay_message_id: "relay-message-1", role: "agent", kind: "proposal",
    content: "Useful template", proposal_json: JSON.stringify(proposal), outcome: "pending", seq: 1, created_at: Date.now(),
  }];
  mockSend.mockRejectedValueOnce(new Error("relay unavailable"));
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(result.current.messages).toHaveLength(1));
  await act(async () => { await result.current.respondToProposal(result.current.messages[0], "approved"); });
  expect(mockImport).toHaveBeenCalledTimes(1);
  expect(mockMessages[0].outcome).toBe("approved");
  expect(result.current.messages[0].outcome).toBe("approved");

  await act(async () => { await result.current.respondToProposal(result.current.messages[0], "approved"); });
  expect(mockImport).toHaveBeenCalledTimes(1);
  expect(mockSend).toHaveBeenCalledTimes(2);
  expect(mockSend.mock.calls[1][1]).toEqual(expect.objectContaining({ idempotencyKey: "message-1:approved" }));
  expect(result.current.proposalErrors["message-1"]).toBe("");
  unmount();
});
