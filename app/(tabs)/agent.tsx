import { FlashList } from "@shopify/flash-list";
import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ProposalCard } from "@/components/agent-access/ProposalCard";
import { useFloatingTabBarHeight } from "@/components/FloatingTabBar";
import { radii, spacing } from "@/constants/design-tokens";
import { useAgentChat } from "@/hooks/useAgentChat";
import { useThemeColors } from "@/hooks/useThemeColors";
import { useLayout } from "@/lib/layout";
import type { AgentMessageRow } from "@/lib/db/schema";
import type { AgentTemplateProposal } from "@/shared/agent-access";

function ChatPicker({ agent }: { agent: ReturnType<typeof useAgentChat> }) {
  const [open, setOpen] = useState(false);
  const title = agent.chat ? "New chat" : "Chats";
  return (
    <>
      <Pressable testID="agent-header-chat-picker" accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`Chats: ${title}. Open chat list.`} onPress={() => setOpen(true)} style={styles.pickerButton}>
        <MaterialCommunityIcons name="robot-outline" size={22} />
        <Text variant="body">{title}</Text>
        <MaterialCommunityIcons name="chevron-down" size={20} />
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable accessibilityLabel="Close chat list" accessibilityRole="button" style={styles.scrim} onPress={() => setOpen(false)}>
          <View testID="agent-chat-menu" style={styles.menu}>
            <Pressable testID="agent-new-chat" accessibilityRole="menuitem" style={styles.menuRow} onPress={() => { setOpen(false); void agent.start(); }}>
              <Text variant="body">New chat</Text><MaterialCommunityIcons name="plus" size={20} />
            </Pressable>
            {agent.chats.map((chat) => (
              <Pressable key={chat.id} testID={`agent-chat-history-row-${chat.id}`} accessibilityRole="menuitem" accessibilityState={{ selected: chat.id === agent.chat?.id }} style={styles.menuRow} onPress={() => { setOpen(false); void agent.selectChat(chat); }}>
                <View style={styles.menuCopy}><Text variant="body">New chat</Text><Text variant="caption">{new Date(chat.created_at).toLocaleString()}</Text></View>
                {chat.id === agent.chat?.id ? <MaterialCommunityIcons name="check" size={20} /> : null}
              </Pressable>
            ))}
          </View>
        </Pressable>
      </Modal>
    </>
  );
}

function MessageBubble({ message, agent, colors }: { message: AgentMessageRow; agent: ReturnType<typeof useAgentChat>; colors: ReturnType<typeof useThemeColors> }) {
  if (message.kind === "proposal" && message.proposal_json) {
    const proposal = JSON.parse(message.proposal_json) as AgentTemplateProposal;
    return <ProposalCard cardId={message.id} proposal={proposal} submittedAt={new Date(message.created_at).toISOString()} outcome={message.outcome as "pending" | "approved" | "rejected"} busy={agent.busy} exerciseNames={agent.exerciseNames} error={agent.proposalErrors[message.id]} onImport={() => void agent.respondToProposal(message, "approved")} onReject={() => void agent.respondToProposal(message, "rejected")} onRetryEvent={() => void agent.respondToProposal(message, message.outcome as "approved" | "rejected")} />;
  }
  if (message.kind === "event") return <Text variant="caption" style={styles.event}>{message.content}</Text>;
  const user = message.role === "user";
  return (
    <View testID={`agent-message-${user ? "user" : "agent"}-${message.id}`} style={[styles.bubble, user ? styles.userBubble : styles.agentBubble, { backgroundColor: user ? colors.inverseSurface : colors.surfaceVariant }, user && { borderColor: colors.outline }]}>
      <Text variant="caption" style={user ? { color: colors.inverseOnSurface } : undefined}>{user ? "You" : "Agent"}</Text>
      <Text variant="body" maxFontSizeMultiplier={1.5} style={user ? { color: colors.inverseOnSurface } : undefined}>{message.content}</Text>
    </View>
  );
}

function Composer({ agent }: { agent: ReturnType<typeof useAgentChat> }) {
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  const submit = async () => {
    void Haptics.selectionAsync();
    if (await agent.send(text)) { setText(""); setFailed(false); }
    else setFailed(true);
  };
  return <View><View style={styles.composer} testID="agent-composer"><TextInput testID="agent-composer-input" accessibilityLabel="Reply to your agent" placeholder="Reply to your agent…" value={text} onChangeText={(value) => { setText(value); setFailed(false); }} maxLength={4000} multiline maxFontSizeMultiplier={1.5} style={styles.input} /><Pressable testID="agent-composer-send" accessibilityRole="button" accessibilityLabel="Send reply" disabled={!text.trim() || agent.busy} onPress={() => void submit()} style={[styles.send, (!text.trim() || agent.busy) && styles.disabled]}><MaterialCommunityIcons name="arrow-up" size={22} /></Pressable></View>{failed ? <Button label="Message not sent. Tap Retry." variant="outline" onPress={() => void submit()} testID="agent-composer-retry" /> : null}</View>;
}

export default function AgentScreen() {
  const colors = useThemeColors();
  const layout = useLayout();
  const tabBarHeight = useFloatingTabBarHeight();
  const agent = useAgentChat();
  const expired = agent.status === "expired";
  const statusText = expired ? "Expired · tap to renew" : agent.status === "connected" ? "Your agent is connected" : agent.status === "idle" ? "Your agent stopped checking. Ask it to resume." : agent.status === "error" ? "Couldn't connect to your agent. Check your connection and try again." : "Waiting for your agent";
  return (
    <KeyboardAvoidingView testID="agent-keyboard-avoid" style={styles.screen} behavior={Platform.OS === "ios" ? "padding" : "height"}>
    <View testID="agent-screen" style={[styles.screen, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { backgroundColor: colors.surface }]}><ChatPicker agent={agent} /></View>
      <View testID={`agent-status-${agent.status}`} accessibilityLiveRegion="polite" style={[styles.status, { backgroundColor: colors.surface }]}><Text variant="caption">{statusText}</Text>{expired ? <Button label="Renew" onPress={agent.renew} loading={agent.busy} testID="agent-renew-chat" /> : null}{agent.status === "error" ? <Button label="Retry" onPress={agent.retry} testID="agent-retry" variant="outline" /> : null}</View>
      <View style={[styles.body, { paddingHorizontal: layout.horizontalPadding, paddingBottom: tabBarHeight + spacing.lg }]}>
        {agent.chat ? <>
          <FlashList testID="agent-chat-list" data={agent.messages} keyExtractor={(item) => item.id} renderItem={({ item }) => <MessageBubble message={item} agent={agent} colors={colors} />} contentContainerStyle={styles.messages} keyboardShouldPersistTaps="handled" ListEmptyComponent={<Text variant="caption">Your agent will reply after you send the copied prompt.</Text>} />
          {!expired ? <><Button label="Copy prompt again" onPress={agent.copyPrompt} variant="outline" testID="agent-copy-prompt-again" /><Composer agent={agent} /></> : null}
        </> : <View testID="agent-empty-state" style={styles.empty}>
          <View style={[styles.robotCircle, { backgroundColor: colors.primaryContainer }]}><MaterialCommunityIcons name="robot-outline" size={32} /></View>
          <Text variant="title">Chat with your agent</Text>
          <Text variant="body">Paste it into Claude, ChatGPT, Codex, or your agent app; it reads your last 90 days and replies here.</Text>
          <Button label="Copy prompt" onPress={agent.copyPrompt} loading={agent.busy} testID="agent-copy-prompt" />
          <Text variant="caption">Chats last 24 hours and renew when reopened.</Text>
        </View>}
      </View>
    </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 }, header: { minHeight: 52, justifyContent: "center", paddingHorizontal: spacing.base },
  pickerButton: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: spacing.sm, alignSelf: "flex-start" },
  scrim: { flex: 1, backgroundColor: "rgba(0,0,0,0.25)", paddingTop: spacing.xxxl + spacing.lg, paddingHorizontal: spacing.base },
  menu: { maxWidth: 420, borderRadius: radii.lg, backgroundColor: "white", padding: spacing.sm },
  menuRow: { minHeight: 52, flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: spacing.sm }, menuCopy: { flex: 1 },
  status: { minHeight: 48, alignItems: "center", justifyContent: "center", paddingHorizontal: spacing.base },
  body: { flex: 1, width: "100%", maxWidth: 768, alignSelf: "center", paddingTop: spacing.base }, empty: { flex: 1, justifyContent: "center", gap: spacing.base },
  robotCircle: { width: spacing.xxxl + spacing.base, height: spacing.xxxl + spacing.base, borderRadius: spacing.xxl, alignItems: "center", justifyContent: "center" },
  messages: { gap: spacing.base, paddingBottom: spacing.base }, event: { alignSelf: "center", marginVertical: spacing.sm },
  bubble: { borderRadius: radii.xl, padding: spacing.base, gap: spacing.xs, maxWidth: "92%", marginBottom: spacing.sm },
  userBubble: { alignSelf: "flex-end", borderWidth: StyleSheet.hairlineWidth }, agentBubble: { alignSelf: "flex-start" },
  composer: { minHeight: 52, flexDirection: "row", alignItems: "flex-end", gap: spacing.sm, marginTop: spacing.sm },
  input: { flex: 1, minHeight: 48, maxHeight: 112, padding: spacing.sm, borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.lg },
  send: { width: 48, height: 48, alignItems: "center", justifyContent: "center" }, disabled: { opacity: 0.4 },
});
