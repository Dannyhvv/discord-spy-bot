import { MessageContext } from './types';

export const CONTEXT_MESSAGES = 100;
export const CONTEXT_CHARACTERS = 48000;

export function selectConversationContext(messages: MessageContext[], maxMessages = CONTEXT_MESSAGES, maxChars = CONTEXT_CHARACTERS): MessageContext[] {
  const selected: MessageContext[] = [];
  let remaining = maxChars;
  for (const message of messages.slice(-maxMessages).reverse()) {
    if (remaining <= 0) break;
    const content = message.content.slice(-remaining);
    selected.unshift({ ...message, content });
    remaining -= content.length;
  }
  return selected;
}

export function formatConversationContext(messages: MessageContext[]): string {
  return messages.map(m => JSON.stringify({
    messageId: m.id, authorId: m.authorId, author: m.author,
    timestamp: new Date(m.timestamp).toISOString(), replyTo: m.replyToId,
    generatedBySpyBot: m.generatedBySpyBot || undefined,
    content: m.content,
  })).join('\n');
}
