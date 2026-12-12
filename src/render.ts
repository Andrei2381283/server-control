import type { FileDiff } from "./diffs.js";

export function splitPlainText(text: string, limit: number): string[] {
  return splitAtLineBoundaries(text, limit);
}

export function splitDiff(diff: string, limit: number): string[] {
  const fence = "```diff\n";
  const suffix = "\n```";
  const escaped = diff.replace(/([\\`])/g, "\\$1");
  return splitAtLineBoundaries(escaped, limit - fence.length - suffix.length)
    .map((part) => `${fence}${part}\n\`\`\``);
}

export function formatDiffSummary(change: FileDiff): string {
  return change.omittedReason
    ? `Изменён файл: ${change.path}\n${change.omittedReason}`
    : `Изменён файл: ${change.path}`;
}

function splitAtLineBoundaries(text: string, limit: number): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split(/(?<=\n)/)) {
    if (line.length > limit) {
      if (current) chunks.push(current);
      current = "";
      for (let offset = 0; offset < line.length; offset += limit) chunks.push(line.slice(offset, offset + limit));
      continue;
    }
    if (current.length + line.length > limit && current) {
      chunks.push(current);
      current = line;
    } else {
      current += line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
