import type { StrategyName } from '../shared/jobs.ts';
import { lookahead, weighted } from './lookahead.ts';
import { BASE_STRATEGIES, type Strategy } from './strategies.ts';

export const STRATEGY_IMPLEMENTATIONS: Record<StrategyName, Strategy> = { ...BASE_STRATEGIES, lookahead, weighted };

/** Strategies that use the planner and prior weights. */
export const PLANNING_STRATEGIES: ReadonlySet<StrategyName> = new Set(['lookahead', 'weighted']);
