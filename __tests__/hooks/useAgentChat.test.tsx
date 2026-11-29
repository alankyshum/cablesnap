// BLD-978: covers AC3 reconnect state and AC5 idempotent approval retries.
import { act, renderHook, waitFor } from "@testing-library/react-native";
import { AppState, type AppStateStatus } from "react-native";
import type { AgentChatRow, AgentMessageRow } from "@/lib/db/schema";

const mockSnapshot = jest.fn(async (options: unknown) => { void options; return { schemaVersion: "1" }; });
const mockRenew = jest.fn(async (session: unknown, snapshot: unknown) => { void session; void snapshot; return { expiresAt: Date.now() + 86_400_000 }; });
const mockImport = jest.fn(async (value: unknown, marker?: string) => { void value; void marker; return "template-id"; });
const mockSend = jest.fn();
const mockSetOutcome = jest.fn();
const mockPoll = jest.fn<Promise<{ expiresAt: number; agentReadAt: number | null; messages: AgentMessageRow[] }>, [unknown, number, boolean, AbortSignal?]>(async () => ({ expiresAt: mockChat.expires_at, agentReadAt: null, messages: [] }));
const mockToastError = jest.fn();
const mockInvalidateQueries = jest.fn(async () => undefined);
const mockBumpQueryVersion = jest.fn();
const mockLeave = jest.fn<Promise<void>, [unknown]>(async () => undefined);
const mockCreate = jest.fn<Promise<unknown>, [unknown]>();
const mockCreateLocal = jest.fn<Promise<AgentChatRow>, [unknown]>();
const mockUpdateLocal = jest.fn<Promise<void>, [string, unknown]>(async () => undefined);
let mockFocused = true;
let mockAppState: AppStateStatus = "active";
const mockAppStateListeners = new Set<(state: AppStateStatus) => void>();
const mockChat: AgentChatRow = {
  id: "chat-1", relay_session_id: "relay-1", owner_token: "", agent_url: "http://example/chat",
  prompt: "prompt", expires_at: Date.now() + 3_600_000, last_seq: 0, created_at: Date.now(),
};
let mockMessages: AgentMessageRow[] = [];

jest.mock("@react-navigation/native", () => ({ useIsFocused: () => mockFocused }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }) }));
jest.mock("@/lib/query", () => ({ bumpQueryVersion: (key: string) => mockBumpQueryVersion(key) }));
jest.mock("@/components/ui/bna-toast", () => ({ useToast: () => ({ success: jest.fn(), error: mockToastError }) }));
jest.mock("@/lib/agent-access-snapshot", () => ({ buildAgentChatSnapshot: (options: unknown) => mockSnapshot(options) }));
jest.mock("@/lib/agent-access-client", () => ({
  acknowledgeAgentChat: jest.fn(async () => undefined), createAgentChat: (snapshot: unknown) => mockCreate(snapshot),
  pollAgentChat: (session: unknown, after: number, longPoll: boolean, signal?: AbortSignal) => mockPoll(session, after, longPoll, signal),
  leaveAgentChat: (session: unknown) => mockLeave(session),
  renewAgentChat: (session: unknown, snapshot: unknown) => mockRenew(session, snapshot),
  sendAgentChatMessage: (session: unknown, body: unknown) => mockSend(session, body),
}));
jest.mock("@/lib/agent-chat-credentials", () => ({ loadAgentChatCredential: jest.fn(async () => "owner"), saveAgentChatCredential: jest.fn() }));
jest.mock("@/lib/db/agent-chat", () => ({
  createLocalAgentChat: (created: unknown) => mockCreateLocal(created), latestLocalAgentChat: jest.fn(async () => mockChat),
  localAgentChats: jest.fn(async () => [mockChat]), localAgentMessages: jest.fn(async () => mockMessages),
  setAgentMessageOutcome: (...args: [string, "approved" | "rejected"]) => mockSetOutcome(...args),
  storeAgentMessages: jest.fn(async () => undefined), updateLocalAgentChat: (chatId: string, values: unknown) => mockUpdateLocal(chatId, values),
}));
jest.mock("@/lib/db/agent-access", () => ({
  getAgentExerciseNames: jest.fn(async () => ({ "exercise-1": "Bench Press" })),
  importAgentTemplate: (value: unknown, marker?: string) => mockImport(value, marker),
}));

import { useAgentChat } from "../../hooks/useAgentChat";

Object.defineProperty(AppState, "currentState", { configurable: true, get: () => mockAppState });
jest.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
  mockAppStateListeners.add(listener);
  return { remove: () => mockAppStateListeners.delete(listener) } as never;
});

const proposal = {
  schemaVersion: "1" as const, kind: "template-proposal" as const,
  template: { name: "Progression", exercises: [{ exerciseId: "exercise-1", targetSets: 3, targetReps: "8-10", restSeconds: 90 }] },
};

beforeEach(() => {
  jest.clearAllMocks(); mockMessages = []; mockFocused = true; mockAppState = "active"; mockAppStateListeners.clear();
  mockPoll.mockResolvedValue({ expiresAt: mockChat.expires_at, agentReadAt: null, messages: [] });
  mockRenew.mockResolvedValue({ expiresAt: Date.now() + 86_400_000 });
  mockSetOutcome.mockImplementation(async (id: string, outcome: "approved" | "rejected") => {
    mockMessages = mockMessages.map((message) => message.id === id ? { ...message, outcome } : message);
  });
  mockCreate.mockResolvedValue({ sessionId: "relay-new", expiresAt: Date.now() + 86_400_000, ownerToken: "owner-new", agentUrl: "http://example/new", prompt: "new prompt" });
  mockCreateLocal.mockResolvedValue({ ...mockChat, id: "chat-new", relay_session_id: "relay-new", created_at: Date.now() });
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

test("BLD first-contact agent read connects the chat before any agent message", async () => {
  mockPoll.mockResolvedValue({ expiresAt: mockChat.expires_at, agentReadAt: Date.now(), messages: [] });
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(result.current.status).toBe("connected"));
  expect(result.current.messages).toEqual([]);
  unmount();
});

test("BLD agent-chat stale agent reads become idle after roughly 60 seconds", async () => {
  mockPoll.mockResolvedValue({ expiresAt: mockChat.expires_at, agentReadAt: Date.now() - 61_000, messages: [] });
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(result.current.status).toBe("idle"));
  expect(result.current.messages).toEqual([]);
  unmount();
});

test("BLD live-loop AC3 a just-created chat is not renewed immediately", async () => {
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockRenew).toHaveBeenCalledTimes(1));
  mockRenew.mockClear();
  await act(async () => { await result.current.start(false); });
  await waitFor(() => expect(result.current.chat?.id).toBe("chat-new"));
  await act(async () => { await Promise.resolve(); });
  expect(mockRenew).not.toHaveBeenCalled();
  unmount();
});

test("BLD agent-chat approval refreshes Templates after one durable import under a double tap", async () => {
  mockMessages = [{
    id: "message-1", chat_id: mockChat.id, relay_message_id: "relay-message-1", role: "agent", kind: "proposal",
    content: "Useful template", proposal_json: JSON.stringify(proposal), outcome: "pending", seq: 1, created_at: Date.now(),
  }];
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(result.current.messages).toHaveLength(1));
  await act(async () => {
    await Promise.all([
      result.current.respondToProposal(result.current.messages[0], "approved"),
      result.current.respondToProposal(result.current.messages[0], "approved"),
    ]);
  });
  expect(mockImport).toHaveBeenCalledTimes(1);
  expect(mockImport).toHaveBeenCalledWith(proposal, "message-1");
  expect(mockBumpQueryVersion).toHaveBeenCalledTimes(1);
  expect(mockBumpQueryVersion).toHaveBeenCalledWith("home");
  expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
  expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["home"] });
  expect(mockMessages[0].outcome).toBe("approved");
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

test("BLD live-loop AC5 switching chats aborts the old poll and ignores its stale result", async () => {
  let resolveOld!: (value: { expiresAt: number; agentReadAt: number | null; messages: AgentMessageRow[] }) => void;
  const oldResult = new Promise<{ expiresAt: number; agentReadAt: number | null; messages: AgentMessageRow[] }>((resolve) => { resolveOld = resolve; });
  mockPoll.mockImplementationOnce((_session, _after, _wait, signal) => {
    expect(signal).toBeDefined();
    return oldResult as never;
  });
  const second = { ...mockChat, id: "chat-2", relay_session_id: "relay-2" };
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockPoll).toHaveBeenCalledTimes(1));
  await act(async () => { await result.current.selectChat(second); });
  await waitFor(() => expect(mockPoll).toHaveBeenCalledTimes(2));
  expect((mockPoll.mock.calls[0][3] as AbortSignal).aborted).toBe(true);
  await act(async () => { resolveOld({ expiresAt: Date.now() + 60_000, agentReadAt: null, messages: [] }); });
  expect(result.current.chat?.id).toBe(second.id);
  expect(mockLeave).toHaveBeenCalledTimes(1);
  unmount();
});

test("BLD live-loop AC6 failed renew is throttled to one toast and Retry is a deliberate retry", async () => {
  mockRenew.mockRejectedValue(new Error("offline"));
  const { result, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockRenew).toHaveBeenCalled());
  expect(mockRenew).toHaveBeenCalledTimes(1);
  expect(mockToastError).toHaveBeenCalledTimes(1);
  expect(result.current.status).toBe("error");
  await act(async () => { await result.current.retry(); });
  expect(mockRenew).toHaveBeenCalledTimes(2);
  expect(mockToastError).toHaveBeenCalledTimes(1);
  unmount();
});

test("BLD live-loop AC4 backgrounding aborts owner polling without forfeiting the server grace window", async () => {
  mockPoll.mockImplementationOnce((_session, _after, _wait, signal) => new Promise(() => {
    expect(signal).toBeDefined();
  }));
  const { rerender, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockPoll).toHaveBeenCalled());
  mockAppState = "background";
  act(() => { for (const listener of mockAppStateListeners) listener("background"); });
  rerender(undefined);
  await waitFor(() => expect((mockPoll.mock.calls[0][3] as AbortSignal).aborted).toBe(true));
  expect(mockLeave).not.toHaveBeenCalled();
  unmount();
});

test("BLD live-loop AC8 leaving the focused chat aborts polling and clears relay presence", async () => {
  mockPoll.mockImplementationOnce((_session, _after, _wait, signal) => new Promise(() => {
    expect(signal).toBeDefined();
  }));
  const { result, rerender, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockPoll).toHaveBeenCalled());
  mockFocused = false;
  rerender(undefined);
  await waitFor(() => expect(mockLeave).toHaveBeenCalledWith(expect.objectContaining({ sessionId: mockChat.relay_session_id })));
  expect((mockPoll.mock.calls[0][3] as AbortSignal).aborted).toBe(true);
  expect(result.current.chat?.id).toBe(mockChat.id);
  unmount();
});

test("BLD agent-chat 410 expires locally and foreground renew restores the same chat", async () => {
  const originalAgentUrl = mockChat.agent_url;
  const expired = Object.assign(new Error("session expired"), { status: 410 });
  mockPoll.mockRejectedValueOnce(expired);
  const { result, rerender, unmount } = renderHook(() => useAgentChat());
  await waitFor(() => expect(mockRenew).toHaveBeenCalledTimes(1));
  mockRenew.mockClear();
  await waitFor(() => expect(result.current.status).toBe("expired"));
  expect(mockUpdateLocal).toHaveBeenCalledWith(mockChat.id, { expires_at: expect.any(Number) });
  expect(mockToastError).not.toHaveBeenCalled();
  expect(result.current.chat?.agent_url).toBe(originalAgentUrl);

  mockAppState = "background";
  act(() => { for (const listener of mockAppStateListeners) listener("background"); });
  rerender(undefined);
  mockAppState = "active";
  mockPoll.mockResolvedValue({ expiresAt: Date.now() + 60_000, agentReadAt: Date.now(), messages: [] });
  act(() => { for (const listener of mockAppStateListeners) listener("active"); });
  rerender(undefined);
  await waitFor(() => expect(mockRenew).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(result.current.status).toBe("connected"));
  expect(result.current.chat?.agent_url).toBe(originalAgentUrl);
  unmount();
});
