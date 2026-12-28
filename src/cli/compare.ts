interface Trial {
  status: string;
  cost: number;
  toolCost: number;
  unsettled: number;
}

// The total already includes each charged tool call. Keep microdollars
// through aggregation, including the cost of unsuccessful attempts.
export function comparisonCosts(group: Trial[]) {
  const passed = group.filter(r => r.status === 'completed').length;
  const complete = passed > 0 && group.every(r => r.unsettled === 0);
  const perSuccess = (amount: number) => (complete ? amount / (passed * 1e6) : null);
  const total = group.reduce((n, r) => n + r.cost, 0);
  const tools = group.reduce((n, r) => n + r.toolCost, 0);
  return {
    passed,
    costPerSuccess: perSuccess(total),
    inferencePerSuccess: perSuccess(total - tools),
    toolPerSuccess: perSuccess(tools)
  };
}
