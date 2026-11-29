export type CustomerGroupLine = {
  id: number;
  lineType?: string | null;
  itemNameSnapshot: string;
  displayNameSnapshot?: string | null;
  workTypeSnapshot?: string | null;
  categoryNameSnapshot?: string | null;
  actionNameSnapshot?: string | null;
  targetPartNameSnapshot?: string | null;
  quantity: number;
  unitPrice: number;
};

export type CustomerLineGroup<T extends CustomerGroupLine> = {
  label: string | null;
  lines: T[];
  amount: number;
};

const clean = (value?: string | null) => value?.trim() || null;
const customLabel = (line: CustomerGroupLine) => {
  const label = clean(line.displayNameSnapshot);
  return label && label !== clean(line.itemNameSnapshot) ? label : null;
};
const area = (line: CustomerGroupLine) => {
  const value = clean(line.workTypeSnapshot);
  return value === 'INTERNAL' || value === 'EXTERNAL' ? value : null;
};
const amount = (line: CustomerGroupLine) => line.unitPrice * line.quantity;

export function groupCustomerEstimateLines<T extends CustomerGroupLine>(lines: readonly T[]): CustomerLineGroup<T>[] {
  const groups: CustomerLineGroup<T>[] = [];
  const laborGroups: { group: CustomerLineGroup<T>; category: string; target: string; action: string; custom: string | null }[] = [];
  for (const line of lines) {
    const target = clean(line.targetPartNameSnapshot);
    const category = clean(line.categoryNameSnapshot);
    const action = clean(line.actionNameSnapshot);
    const custom = customLabel(line);
    if (line.lineType === 'LABOR' && area(line) && target && category && action) {
      const match = laborGroups.find(candidate =>
        candidate.group.lines[0].workTypeSnapshot === line.workTypeSnapshot &&
        candidate.target === target && candidate.category === category && candidate.custom === custom &&
        (candidate.action === action ||
          (area(line) === 'EXTERNAL' && [candidate.action, action].every(value => value === '修理' || value === '加工') &&
            (candidate.action === '修理' || action === '修理'))));
      if (match) {
        match.group.lines.push(line);
        match.group.amount += amount(line);
      } else {
        const group = { label: null, lines: [line], amount: amount(line) };
        groups.push(group);
        laborGroups.push({ group, category, target, action, custom });
      }
    } else if (line.lineType !== 'PART') {
      groups.push({ label: null, lines: [line], amount: amount(line) });
    }
  }
  for (const line of lines) {
    if (line.lineType !== 'PART') continue;
    const target = clean(line.targetPartNameSnapshot) ?? clean(line.itemNameSnapshot);
    const matches = laborGroups.filter(candidate =>
      area(line) && area(candidate.group.lines[0]) === area(line) && candidate.target === target &&
      (!clean(line.categoryNameSnapshot) || clean(line.categoryNameSnapshot) === candidate.category) &&
      (!clean(line.actionNameSnapshot) || clean(line.actionNameSnapshot) === candidate.action) &&
      (!customLabel(line) || customLabel(line) === candidate.custom));
    if (matches.length === 1) {
      matches[0].group.lines.push(line);
      matches[0].group.amount += amount(line);
    } else {
      groups.push({ label: null, lines: [line], amount: amount(line) });
    }
  }
  return groups.map(group => {
    const labor = group.lines.find(line => line.lineType === 'LABOR');
    if (!labor || group.lines.length < 2) return group;
    const custom = customLabel(labor);
    const target = clean(labor.targetPartNameSnapshot);
    const actions = new Set(group.lines.filter(line => line.lineType === 'LABOR').map(line => clean(line.actionNameSnapshot)));
    return { ...group, label: custom ?? (target ? `${target} ${actions.has('修理') ? '修理' : clean(labor.actionNameSnapshot)}` : null) };
  });
}
