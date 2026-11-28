import type { IActionContext, IQuerySourceWrapper } from '@comunica/types';
import type { Algebra } from '@comunica/utils-algebra';
import type { SafePromise } from 'result-interface';
import type { Assignment } from './PlanBuilder';
import type { QueryAnalysis } from './QueryAnalysis';
import type { IPruningTrace } from './Trace';

export interface ISourceSelection {
  /** The source assignments, without duplicates. */
  assignments: Assignment[];
  /** Counters describing the selection (solutions of the summary, ASK queries, pruned solutions...). */
  statistics: Record<string, number>;
  /** What each stage pruned, when the trace is enabled. */
  trace?: IPruningTrace;
}

/**
 * What differs between result-aware source selection strategies: the summary, the rewriting of the query over
 * it, and the filtering of its solutions. The plan is built from the assignments by the shared actor. A selection
 * fails, without rejecting, when its summary cannot be loaded.
 */
export interface ISourceSelectionStrategy {
  select: (
    operation: Algebra.Operation,
    analysis: QueryAnalysis,
    sources: readonly IQuerySourceWrapper[],
    context: IActionContext,
  ) => SafePromise<ISourceSelection>;
}

/** The SPARQL endpoint URL of a source, which names its graph in a summary. */
export function sourceUrl(source: IQuerySourceWrapper): string | undefined {
  const reference = source.source.referenceValue;
  return typeof reference === 'string' ? reference : undefined;
}

/** The index of the source of every summary graph that names a source. */
export function sourceIndexes(sources: readonly IQuerySourceWrapper[]): Map<string, number> {
  const indexes = new Map<string, number>();
  for (const [ index, source ] of sources.entries()) {
    const url = sourceUrl(source);
    if (url !== undefined) {
      indexes.set(url, index);
    }
  }
  return indexes;
}

/** Removes duplicate assignments. */
export function distinctAssignments(assignments: Iterable<Assignment>): Assignment[] {
  const found = new Map<string, Assignment>();
  for (const assignment of assignments) {
    found.set(assignment.map(source => source ?? '-').join(','), assignment);
  }
  return [ ...found.values() ];
}
