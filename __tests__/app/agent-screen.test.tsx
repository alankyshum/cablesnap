// BLD agent-chat: first-contact composer remains usable while waiting for an agent.
import { act, fireEvent, render } from "@testing-library/react-native";
import type { ReactNode } from "react";
import { KeyboardAvoidingView, Platform } from "react-native";
import type { AgentChatRow } from "@/lib/db/schema";

const mockSend = jest.fn(async () => true);
let mockStatus = "waiting";
const mockChat: AgentChatRow = {
  id: "chat-1", relay_session_id: "relay-1", owner_token: "", agent_url: "http://example/chat",
  prompt: "prompt", expires_at: Date.now() + 3_600_000, last_seq: 0, created_at: Date.now(),
};

jest.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
jest.mock("@/hooks/useAgentChat", () => ({
  useAgentChat: () => ({
    chat: mockChat, chats: [mockChat], messages: [], exerciseNames: {}, proposalErrors: {}, busy: false,
    status: mockStatus, start: jest.fn(), selectChat: jest.fn(), copyPrompt: jest.fn(), renew: jest.fn(),
    send: mockSend, respondToProposal: jest.fn(), retry: jest.fn(), now: Date.now(),
  }),
}));
jest.mock("@/hooks/useThemeColors", () => ({ useThemeColors: () => ({ background: "#fff", surface: "#fff", surfaceVariant: "#eee", primary: "#000", onPrimary: "#fff", primaryContainer: "#ddd" }) }));
jest.mock("@/lib/layout", () => ({ useLayout: () => ({ horizontalPadding: 16 }) }));
jest.mock("@/components/FloatingTabBar", () => ({ useFloatingTabBarHeight: () => 0 }));
jest.mock("@shopify/flash-list", () => ({ FlashList: ({ data, renderItem, ListEmptyComponent }: { data: unknown[]; renderItem: (value: { item: unknown }) => ReactNode; ListEmptyComponent: ReactNode }) => data.length ? data.map((item) => renderItem({ item })) : ListEmptyComponent }));

import AgentScreen from "../../app/(tabs)/agent";

beforeEach(() => { mockStatus = "waiting"; });

test("BLD first-contact composer is usable before the first agent message", async () => {
  const view = render(<AgentScreen />);
  const input = view.getByTestId("agent-composer-input");
  const send = view.getByTestId("agent-composer-send");
  fireEvent.changeText(input, "Analyze my recent strength trend");
  expect(send.props.accessibilityState?.disabled ?? send.props.disabled).not.toBe(true);
  await act(async () => { fireEvent.press(send); });
  expect(mockSend).toHaveBeenCalledWith("Analyze my recent strength trend");
  expect(view.getByTestId("agent-status-waiting")).toBeTruthy();
});

test("BLD stale agent status explains how to resume and keeps the composer usable", () => {
  mockStatus = "idle";
  const view = render(<AgentScreen />);
  expect(view.getByTestId("agent-status-idle")).toBeTruthy();
  expect(view.getByText("Your agent stopped checking. Ask it to resume.")).toBeTruthy();
  expect(view.getByTestId("agent-composer-input")).toBeTruthy();
});

test("BLD Android composer moves above the software keyboard", () => {
  const original = Platform.OS;
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  try {
    const view = render(<AgentScreen />);
    expect(view.UNSAFE_getByType(KeyboardAvoidingView).props.behavior).toBe("height");
  } finally {
    Object.defineProperty(Platform, "OS", { configurable: true, value: original });
  }
});
