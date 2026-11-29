import assert from 'node:assert/strict';
import test from 'node:test';
import { groupCustomerEstimateLines, type CustomerGroupLine } from './customer-estimate-groups';
import { selectedOptionTotal } from './estimate-option-totals';

const labor = (id: number, price: number, target: string, action: string, area = 'EXTERNAL', category = 'リューズ・チューブ'): CustomerGroupLine => ({
  id, lineType: 'LABOR', itemNameSnapshot: `${target} ${action}`, displayNameSnapshot: `${target} ${action}`,
  workTypeSnapshot: area, categoryNameSnapshot: category, actionNameSnapshot: action,
  targetPartNameSnapshot: target, quantity: 1, unitPrice: price,
});
const part = (id: number, price: number, target: string, area = 'EXTERNAL'): CustomerGroupLine => ({
  id, lineType: 'PART', itemNameSnapshot: target, displayNameSnapshot: null,
  workTypeSnapshot: area, categoryNameSnapshot: null, actionNameSnapshot: null,
  targetPartNameSnapshot: null, quantity: 1, unitPrice: price,
});

test('C-1003 saved lines group by target and action, retaining base amounts and all details', () => {
  const target = 'リューズ（ねじ込み）';
  const common = [labor(1, 10000, target, '修理'), labor(2, 5000, target, '加工'), part(3, 5000, target)];
  const plan = [labor(4, 6000, 'ムーブメント', '交換', 'INTERNAL', 'ムーブメント'), part(5, 5000, 'ムーブメント', 'INTERNAL')];
  const commonGroups = groupCustomerEstimateLines(common);
  const planGroups = groupCustomerEstimateLines(plan);
  assert.deepEqual(commonGroups.map(group => [group.label, group.amount]), [[`${target} 修理`, 20000]]);
  assert.deepEqual(planGroups.map(group => [group.label, group.amount]), [['ムーブメント 交換', 11000]]);
  assert.deepEqual([...commonGroups, ...planGroups].flatMap(group => group.lines.map(line => line.id)), [1, 2, 3, 4, 5]);
  for (const mode of ['INCLUSIVE', 'EXCLUSIVE'] as const) {
    const total = selectedOptionTotal(common, { lines: plan }, [], mode);
    assert.equal(total.commonAmount, 20000);
    assert.equal(total.planAmount, 11000);
    assert.equal(total.grossAmount, mode === 'INCLUSIVE' ? 31000 : 34100);
  }
  assert.equal(selectedOptionTotal(common, { lines: [] }, [], 'EXCLUSIVE').grossAmount, 22000);
});

test('unrelated actions, areas and explicit labels remain separate', () => {
  const base = labor(1, 1000, 'ケース', '修理');
  const lines = [base, labor(2, 2000, 'ケース', '交換'), labor(3, 3000, 'ケース', '修理', 'INTERNAL'),
    { ...labor(4, 4000, 'ケース', '加工'), displayNameSnapshot: '特注仕上げ' },
    labor(5, 5000, '文字盤', '修理')];
  assert.equal(groupCustomerEstimateLines(lines).length, lines.length);
});

test('ambiguous part, fuzzy name and different area do not attach', () => {
  const lines = [labor(1, 1000, 'ケース', '修理', 'EXTERNAL', '外装'),
    labor(2, 2000, 'ケース', '交換', 'EXTERNAL', '外装'),
    part(3, 3000, 'ケース'), part(4, 4000, 'ケース周辺'), part(5, 5000, 'ケース', 'INTERNAL')];
  const groups = groupCustomerEstimateLines(lines);
  assert.equal(groups.length, lines.length);
  assert.ok(groups.every(group => group.lines.length === 1));
});

test('tax rounding uses original lines across groups', () => {
  const lines = [labor(1, 101, 'ケース', '修理', 'EXTERNAL', '外装'), part(2, 102, 'ケース')];
  assert.equal(groupCustomerEstimateLines(lines)[0].amount, 203);
  assert.equal(selectedOptionTotal(lines, { lines: [] }, [], 'EXCLUSIVE').grossAmount, 223);
});
