/** Antigravity's carousel fence is presentation markup, not a source-code block. */
export function normalizeAntigravityMarkdown(text: string): string {
  const lines = text.split(/\r?\n/u);
  const output: string[] = [];
  let fence: { marker: string; length: number; carousel: boolean } | null = null;
  const closes = (line: string, marker: string, length: number) => {
    const match = /^ {0,3}(`+|~+)\s*$/u.exec(line);
    return !!match && match[1][0] === marker && match[1].length >= length;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (fence) {
      if (closes(line, fence.marker, fence.length)) { output.push(fence.carousel ? "" : line); fence = null; }
      else output.push(fence.carousel && /^\s*<!--\s*slide\s*-->\s*$/iu.test(line) ? "\n" : line);
      continue;
    }
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!match) { output.push(line); continue; }
    const marker = match[1][0], length = match[1].length;
    const carousel = match[2].trim().toLowerCase() === "carousel" && lines.slice(index + 1).some(next => closes(next, marker, length));
    fence = { marker, length, carousel };
    output.push(carousel ? "" : line);
  }
  return output
    .join("\n")
    .replace(/\[([^\]\r\n]*)\]\(\s*<?sidecar:\/\/swarm\/[^\s)>\r\n]*>?\s*\)/giu, "[$1](#swarm-board)");
}
