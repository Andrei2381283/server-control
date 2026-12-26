export const codexEfforts = ["low", "medium", "high", "xhigh"] as const;
export type CodexEffort = typeof codexEfforts[number];

export const codexEffortLabels: Record<CodexEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
};

export type CodexModel = {
  model: string;
  displayName: string;
  efforts: readonly CodexEffort[];
};

export type CodexModelChoice = {
  model: string;
  effort: CodexEffort;
};

export function formatCodexModel(settings: Partial<CodexModelChoice>): string {
  return [
    "Модель — " + (settings.model ?? "из настроек Codex"),
    "Effort — " + (settings.effort ?? "из настроек Codex"),
  ].join("\n");
}
