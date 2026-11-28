import { FlashList } from "@shopify/flash-list";
import { StyleSheet, View } from "react-native";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useFloatingTabBarHeight } from "@/components/FloatingTabBar";
import { radii, spacing } from "@/constants/design-tokens";
import { useAgentChat } from "@/hooks/useAgentChat";
import { useThemeColors } from "@/hooks/useThemeColors";
import { useLayout } from "@/lib/layout";
import type { AgentMessageRow } from "@/lib/db/schema";

function MessageBubble({ message, colors }: { message: AgentMessageRow; colors: ReturnType<typeof useThemeColors> }) {
  return (
    <View testID={`agent-message-agent-${message.id}`} style={[styles.bubble, { backgroundColor: colors.surfaceVariant }]}>
      <Text variant="caption">Agent</Text>
      <Text variant="body" maxFontSizeMultiplier={1.5}>{message.content}</Text>
    </View>
  );
}

export default function AgentScreen() {
  const colors = useThemeColors();
  const layout = useLayout();
  const tabBarHeight = useFloatingTabBarHeight();
  const agent = useAgentChat();
  const horizontalPadding = layout.horizontalPadding;

  return (
    <View testID="agent-screen" style={[styles.screen, { backgroundColor: colors.background }]}> 
      <View
        testID="agent-status-waiting"
        accessibilityLiveRegion="polite"
        style={[styles.status, { backgroundColor: colors.surface }]}
      >
        <Text variant="caption">Waiting for your agent</Text>
      </View>
      <View style={[styles.body, { paddingHorizontal: horizontalPadding, paddingBottom: tabBarHeight + spacing.lg }]}> 
        {agent.chat ? (
          <>
            <FlashList
              testID="agent-chat-list"
              data={agent.messages}
              keyExtractor={(item) => item.id}
              renderItem={({ item }) => <MessageBubble message={item} colors={colors} />}
              contentContainerStyle={styles.messages}
              ListEmptyComponent={<Text variant="caption">Your agent will reply after you send the copied prompt.</Text>}
            />
            <Button label="Copy prompt again" onPress={agent.copyPrompt} loading={agent.busy} variant="outline" testID="agent-copy-prompt-again" />
          </>
        ) : (
          <View testID="agent-empty-state" style={styles.empty}>
            <Text variant="title">Chat with your agent</Text>
            <Text variant="body">Paste it into Claude, ChatGPT, Codex, or your agent app; it reads your last 90 days and replies here.</Text>
            <Button label="Copy prompt" onPress={agent.copyPrompt} loading={agent.busy} testID="agent-copy-prompt" />
            <Text variant="caption">Chats last 24 hours and renew when reopened.</Text>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  status: { minHeight: 48, alignItems: "center", justifyContent: "center" },
  body: { flex: 1, width: "100%", maxWidth: 768, alignSelf: "center", paddingTop: spacing.base },
  empty: { flex: 1, justifyContent: "center", gap: spacing.base },
  messages: { gap: spacing.base, paddingBottom: spacing.base },
  bubble: { borderRadius: radii.xl, padding: spacing.base, gap: spacing.xs, maxWidth: "92%", marginBottom: spacing.sm },
});
