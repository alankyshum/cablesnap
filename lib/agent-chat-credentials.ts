import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";

const memoryCredentials = new Map<string, string>();

const key = (chatId: string) => `agent-chat-owner-${chatId}`;

export async function saveAgentChatCredential(chatId: string, ownerToken: string): Promise<void> {
  if (Platform.OS === "web") memoryCredentials.set(chatId, ownerToken);
  else await SecureStore.setItemAsync(key(chatId), ownerToken);
}

export async function loadAgentChatCredential(chatId: string): Promise<string> {
  if (Platform.OS === "web") return memoryCredentials.get(chatId) || "";
  return (await SecureStore.getItemAsync(key(chatId))) || "";
}
