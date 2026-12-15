const labels = {
  active: 'Goal active',
  paused: 'Goal paused',
  blocked: 'Goal blocked',
  usageLimited: 'Goal hit usage limit',
  budgetLimited: 'Goal hit token budget',
  complete: 'Goal achieved',
} as const;

export interface ChatGoal {
  objective: string;
  status: keyof typeof labels;
  reason?: string;
}

export function goalLabel(goal: ChatGoal, running: boolean): string {
  return goal.status === 'active' && running ? 'Pursuing goal' : labels[goal.status];
}

export function chatGoal(value: unknown): ChatGoal | null {
  if (!value || typeof value !== 'object') return null;
  const { objective, status, reason } = value as Partial<ChatGoal>;
  if (typeof objective !== 'string' || !objective.trim() || typeof status !== 'string' || !Object.hasOwn(labels, status)) return null;
  return { objective, status, ...(typeof reason === 'string' && { reason }) };
}
