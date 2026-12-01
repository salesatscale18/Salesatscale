"use client";

import type { AssistantChatApi, TurnEvent } from "@/lib/assistant/types";

/**
 * The microphone's place in the assistant's composer (decision D4; built by the Voice session).
 * Dictation: call `appendText` with the recognised words (the owner then sends as usual).
 * Voice mode: call `send(text, language)`; the panel shows the streamed events, and `onTurnEvent` passes each one
 * on so the reply's `done.spoken` can be read aloud. `cancel` stops the turn in flight (the owner speaks over it).
 * Renders nothing until the Voice session fills it in.
 */
export type MicSlotProps = {
  api: AssistantChatApi;
  conversationId: string | null;
  busy: boolean;
  disabled: boolean;
  appendText: (text: string) => void;
  send: (text: string, language?: string) => Promise<void>;
  cancel: () => void;
  /** Subscribes to the panel's turn events; returns an unsubscribe function. */
  onTurnEvent: (listener: (e: TurnEvent) => void) => () => void;
};

export function AssistantMicSlot(props: MicSlotProps) {
  void props;
  return null;
}
