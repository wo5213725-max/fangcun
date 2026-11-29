const WRITING_DIRECTIVE_OPEN = /^[\t ]*:::writing(?:[\t ]*\{[^\r\n}]*\})?[\t ]*$/u;
const DIRECTIVE_CLOSE = /^[\t ]*:::[\t ]*$/u;
const FENCE = /^[\t ]*(`{3,}|~{3,})/u;

/** Removes the presentation-only writing wrapper emitted by the Codex app. */
export function normalizeChatMarkdown(markdown: string): string {
  const parts = markdown.split(/(\r\n|\n|\r)/u);
  let writingDepth = 0;
  let codeFence: "`" | "~" | null = null;

  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index]!;
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1]![0] as "`" | "~";
      if (codeFence === null) codeFence = marker;
      else if (codeFence === marker) codeFence = null;
      continue;
    }
    if (codeFence !== null) continue;

    if (WRITING_DIRECTIVE_OPEN.test(line)) {
      writingDepth += 1;
      parts[index] = "";
      if (parts[index + 1] !== undefined) parts[index + 1] = "";
    } else if (writingDepth > 0 && DIRECTIVE_CLOSE.test(line)) {
      writingDepth -= 1;
      parts[index] = "";
    }
  }
  return parts.join("");
}
