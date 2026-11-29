type TurnStep = {
  index: number;
  type?: string;
  messages?: { role: string; text: string }[];
  attachments?: { displayName: string }[];
};

/** Find the start of the reply to the latest user turn in a contiguous timeline. */
export function latestAntigravityTurn(steps: readonly TurnStep[]) {
  let reply: number | null = null;
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index]!;
    if (step.messages?.some(message => message.role === "assistant" && message.text.trim())) reply = step.index;
    const userText = step.messages?.filter(message => message.role === "user" && message.text.trim()).map(message => message.text).join(" ");
    if (userText || step.type === "CORTEX_STEP_TYPE_USER_INPUT") {
      const text = userText || step.attachments?.map(file => file.displayName).join(" ") || "用户消息";
      return { text: text.replace(/\s+/gu, " ").trim(), reply };
    }
  }
  return null;
}
