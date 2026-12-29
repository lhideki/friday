import type {Metric, MetricGoal} from '../contracts/index.ts';

export const metricNames: Record<Metric, string> = {
  accuracy: '正解率',
  precision: '適合率',
  recall: '再現率',
  f1: 'F1'
};

export const goalLabel = (goal: MetricGoal) => metricNames[goal.metric] + ' ' + goal.operator + ' ' + goal.value;
