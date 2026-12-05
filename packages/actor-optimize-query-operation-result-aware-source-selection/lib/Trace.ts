import type { IQuerySourceWrapper } from '@comunica/types';
import { Algebra } from '@comunica/utils-algebra';
import { sourceUrl } from './ISourceSelectionStrategy';
import type { Assignment } from './PlanBuilder';
import type { QueryAnalysis } from './QueryAnalysis';
import { sparqlTerm } from './SummaryQuery';

/** The removed assignments listed per stage at most; the others are only counted. */
export const MAX_REMOVED = 200;

/** What one stage of a source selection pruned. */
export interface IPruningStage {
  stage: string;
  /** The (pattern, source) pairs before and after the stage. */
  pairsIn: number;
  pairsOut: number;
  /** The pairs the stage removed, as `<pattern index> <source>`. */
  removedPairs: string[];
  /** The removed pairs by cause: the cause of the first removed assignment that used the pair. */
  causes: Record<string, number>;
  /** The assignments the stage removed, with their cause, at most `MAX_REMOVED`. */
  removed: { assignment: (string | null)[]; cause: string }[];
  /** The number of assignments the stage removed. */
  removedTotal: number;
}

/** What a source selection pruned, stage by stage, from the exhaustive assignment. */
export interface IPruningTrace {
  /** The patterns, in SPARQL syntax, by index. */
  patterns: string[];
  /** The (pattern, source) pairs of the exhaustive assignment. */
  exhaustivePairs: number;
  stages: IPruningStage[];
}

/** A removed assignment and why it was removed. */
export interface IRemoval {
  assignment: Assignment;
  cause: string;
}

/**
 * Records the pruning of a source selection. A pair is the assignment of a source to a pattern; a stage maps the
 * pairs before it to the pairs after it, and the removed pairs are attributed to causes.
 */
export class PruningTrace {
  public readonly stages: IPruningStage[] = [];
  private readonly urls: string[];

  public constructor(private readonly analysis: QueryAnalysis, sources: readonly IQuerySourceWrapper[]) {
    this.urls = sources.map((source, index) => sourceUrl(source) ?? String(index));
  }

  /** Every pair of the exhaustive assignment. */
  public exhaustive(): Set<string> {
    return new Set(this.analysis.patterns.flatMap((_, pattern) => this.urls.map((_url, source) =>
      this.pair(pattern, source))));
  }

  /** The pairs used by assignments. */
  public pairs(assignments: Iterable<Assignment>): Set<string> {
    const pairs = new Set<string>();
    for (const assignment of assignments) {
      for (const [ pattern, source ] of assignment.entries()) {
        if (source !== undefined) {
          pairs.add(this.pair(pattern, source));
        }
      }
    }
    return pairs;
  }

  /**
   * Records a stage that keeps the pairs `after` of the pairs `before`. A removed pair takes the cause of the first
   * removal using it, or `cause` (of the pair) when no removal does: a pair that no solution produced.
   */
  public stage(
    name: string,
    before: ReadonlySet<string>,
    after: ReadonlySet<string>,
    log: readonly IRemoval[] | RemovalLog,
    cause: string | ((pair: string) => string),
  ): void {
    const removals = log instanceof RemovalLog ? log.removals : log;
    const removedPairs = [ ...before ].filter(pair => !after.has(pair)).sort(comparePairs);
    const firstCause = new Map<string, string>();
    for (const removal of removals) {
      for (const pair of this.pairs([ removal.assignment ])) {
        if (!firstCause.has(pair)) {
          firstCause.set(pair, removal.cause);
        }
      }
    }
    const causes: Record<string, number> = {};
    for (const pair of removedPairs) {
      const reason = firstCause.get(pair) ?? (typeof cause === 'string' ? cause : cause(pair));
      causes[reason] = (causes[reason] ?? 0) + 1;
    }
    this.stages.push({
      stage: name,
      pairsIn: before.size,
      pairsOut: after.size,
      removedPairs,
      causes,
      removed: removals.slice(0, MAX_REMOVED).map(removal => ({
        assignment: removal.assignment.map(source => source === undefined ? null : this.urls[source]),
        cause: removal.cause,
      })),
      removedTotal: log instanceof RemovalLog ? log.total : removals.length,
    });
  }

  public result(): IPruningTrace {
    return {
      patterns: this.analysis.patterns.map(pattern => [ pattern.subject, pattern.predicate, pattern.object ]
        .map(sparqlTerm).join(' ')),
      exhaustivePairs: this.analysis.patterns.length * this.urls.length,
      stages: this.stages,
    };
  }

  public pair(pattern: number, source: number): string {
    return `${pattern} ${this.urls[source]}`;
  }
}

/**
 * The removals of a stage, logged in order with bounded memory: it keeps only what `PruningTrace.stage` reads, the
 * first `MAX_REMOVED` removals and the first removal using each pair, and counts the others. A stage over many
 * solutions over the LCGs removes the same few assignments many times.
 */
export class RemovalLog {
  public readonly removals: IRemoval[] = [];
  public total = 0;
  private readonly seen = new Set<string>();

  public constructor(private readonly trace: PruningTrace) {}

  public add(removal: IRemoval): void {
    this.total++;
    let fresh = false;
    for (const pair of this.trace.pairs([ removal.assignment ])) {
      if (!this.seen.has(pair)) {
        this.seen.add(pair);
        fresh = true;
      }
    }
    if (fresh || this.removals.length < MAX_REMOVED) {
      this.removals.push(removal);
    }
  }
}

/** Orders pairs by pattern index, then by source. */
function comparePairs(left: string, right: string): number {
  const [ leftPattern, leftSource ] = splitPair(left);
  const [ rightPattern, rightSource ] = splitPair(right);
  return leftPattern - rightPattern || leftSource.localeCompare(rightSource);
}

function splitPair(pair: string): [number, string] {
  const space = pair.indexOf(' ');
  return [ Number(pair.slice(0, space)), pair.slice(space + 1) ];
}

/** An expression in SPARQL syntax, for the causes of the trace. */
export function expressionString(expression: Algebra.Expression): string {
  const known = <Algebra.KnownExpression> expression;
  switch (known.subType) {
    case Algebra.ExpressionTypes.TERM:
      return sparqlTerm(known.term);
    case Algebra.ExpressionTypes.OPERATOR: {
      const args = known.args.map(arg => expressionString(arg));
      if (args.length === 2 && /^[!=<>&|+\-*/]+$/u.test(known.operator)) {
        return `(${args[0]} ${known.operator} ${args[1]})`;
      }
      if (args.length === 1 && known.operator === '!') {
        return `!${args[0]}`;
      }
      return `${known.operator.toUpperCase()}(${args.join(', ')})`;
    }
    case Algebra.ExpressionTypes.NAMED:
      return `<${known.name.value}>(${known.args.map(arg => expressionString(arg)).join(', ')})`;
    default:
      return known.subType;
  }
}
