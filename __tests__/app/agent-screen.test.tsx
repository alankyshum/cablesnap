// BLD-978: covers AC1 first-contact composer availability.
import { act, fireEvent, render } from "@testing-library/react-native";
import type { ReactNode } from "react";
import { KeyboardAvoidingView, Platform, StyleSheet } from "react-native";
import type { AgentChatRow, AgentMessageRow } from "@/lib/db/schema";
import { Colors } from "@/theme/colors";

const mockSend = jest.fn(async () => true);
let mockStatus = "waiting";
let mockScheme: "light" | "dark" = "light";
let mockMessages: AgentMessageRow[] = [];
const mockChat: AgentChatRow = {
  id: "chat-1", relay_session_id: "relay-1", owner_token: "", agent_url: "http://example/chat",
  prompt: "prompt", expires_at: Date.now() + 3_600_000, last_seq: 0, created_at: Date.now(),
};

jest.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
jest.mock("@/hooks/useAgentChat", () => ({
  useAgentChat: () => ({
    chat: mockChat, chats: [mockChat], messages: mockMessages, exerciseNames: {}, proposalErrors: {}, busy: false,
    status: mockStatus, start: jest.fn(), selectChat: jest.fn(), copyPrompt: jest.fn(), renew: jest.fn(),
    send: mockSend, respondToProposal: jest.fn(), retry: jest.fn(), now: Date.now(),
  }),
}));
jest.mock("@/hooks/useColorScheme", () => ({ useColorScheme: () => mockScheme }));
jest.mock("@/lib/layout", () => ({ useLayout: () => ({ horizontalPadding: 16 }) }));
jest.mock("@/components/FloatingTabBar", () => ({ useFloatingTabBarHeight: () => 0 }));
jest.mock("@shopify/flash-list", () => {
  const { Fragment } = require("react");
  return { FlashList: ({ data, renderItem, keyExtractor, ListEmptyComponent }: { data: unknown[]; renderItem: (value: { item: unknown }) => ReactNode; keyExtractor: (item: unknown) => string; ListEmptyComponent: ReactNode }) => data.length ? data.map((item) => <Fragment key={keyExtractor(item)}>{renderItem({ item })}</Fragment>) : ListEmptyComponent };
});

import AgentScreen from "../../app/(tabs)/agent";

beforeEach(() => { mockStatus = "waiting"; mockScheme = "light"; mockMessages = []; });

function contrastRatio(a: string, b: string) {
  const luminance = (hex: string) => {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Expected six-digit hex color: ${hex}`);
    const channels = [1, 3, 5].map((offset) => {
      const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const values = [luminance(a), luminance(b)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

test.each(["light", "dark"] as const)("sent message colors are distinct and meet AA in %s mode", (scheme) => {
  mockScheme = scheme;
  const message: AgentMessageRow = {
    id: "1", chat_id: "chat-1", relay_message_id: "relay-1", role: "user", kind: "text",
    content: "My message", proposal_json: null, outcome: "pending", seq: 1, created_at: Date.now(),
  };
  mockMessages = [message, { ...message, id: "2", relay_message_id: "relay-2", role: "agent", content: "Agent reply" }];
  const view = render(<AgentScreen />);
  const user = StyleSheet.flatten(view.getByTestId("agent-message-user-1").props.style);
  const agent = StyleSheet.flatten(view.getByTestId("agent-message-agent-2").props.style);
  const label = StyleSheet.flatten(view.getByText("You").props.style);
  const body = StyleSheet.flatten(view.getByText("My message").props.style);

  expect(user.backgroundColor).toBe(scheme === "dark" ? Colors.dark.background : Colors.light.secondary);
  expect(label.color).toBe(scheme === "dark" ? Colors.dark.foreground : Colors.light.secondaryForeground);
  expect(body.color).toBe(label.color);
  expect(contrastRatio(label.color, user.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(body.color, user.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  expect(agent.backgroundColor).toBe(Colors[scheme].muted);
  expect(user.backgroundColor).not.toBe(agent.backgroundColor);
  expect(user.borderWidth).toBeGreaterThan(0);
  expect(user.borderColor).toBe(Colors[scheme].border);
  expect(user.alignSelf).toBe("flex-end");
  expect(agent.alignSelf).toBe("flex-start");
});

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
