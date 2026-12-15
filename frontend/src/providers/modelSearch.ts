export function matchesModel(query: string, label: string, id: string): boolean {
  const text = `${label} ${id}`.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => text.includes(word));
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

export const modelTokenCount = (tokens: number): string => compact.format(tokens);
