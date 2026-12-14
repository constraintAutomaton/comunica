import {
  ActorOptimizeQueryOperationAssignSourcesExhaustive,
} from '@comunica/actor-optimize-query-operation-assign-sources-exhaustive';
import type {
  IActionOptimizeQueryOperation,
  IActorOptimizeQueryOperationArgs,
  IActorOptimizeQueryOperationOutput,
} from '@comunica/bus-optimize-query-operation';
import { KeysInitQuery, KeysQueryOperation } from '@comunica/context-entries';
import { ActionContextKey } from '@comunica/core';
import { AlgebraFactory } from '@comunica/utils-algebra';
import type { Result } from 'result-interface';
import { error, isError, result } from 'result-interface';
import { FedUpStrategy } from './FedUpStrategy';
import type { ISourceSelectionStrategy } from './ISourceSelectionStrategy';
import { sourceUrl } from './ISourceSelectionStrategy';
import { PlanBuilder } from './PlanBuilder';
import { QueryAnalysis } from './QueryAnalysis';
import { SassStrategy } from './SassStrategy';
import { sparqlTerm } from './SummaryQuery';
import type { IPruningTrace } from './Trace';

export interface ISourceSelectionStatistics {
  strategy: string;
  /** The plan built from the assignments, when the strategy ran. */
  plan?: string;
  /** Why the exhaustive assignment was used instead, if it was. */
  fallback?: string;
  planningTime: number;
  patterns: number;
  assignments: number;
  /** The number of (pattern, source) pairs of the plan. */
  patternSources: number;
  /** The sources of each pattern, by pattern in SPARQL syntax. */
  selectedSources?: Record<string, string[]>;
  /** What each stage pruned, when the trace is enabled. */
  pruning?: IPruningTrace;
  [key: string]: unknown;
}

export const KeysResultAwareSourceSelection = {
  /** The summary: the FedUP N-Quads file, or the folder of the LCGs written by shex-to-summary. */
  summary: new ActionContextKey<string>(
    '@comunica/actor-optimize-query-operation-result-aware-source-selection:summary',
  ),
  /** An array receiving the statistics of every source selection. */
  statistics: new ActionContextKey<ISourceSelectionStatistics[]>(
    '@comunica/actor-optimize-query-operation-result-aware-source-selection:statistics',
  ),
  /** Whether the statistics record what each stage of the selection pruned (off by default). */
  trace: new ActionContextKey<boolean>(
    '@comunica/actor-optimize-query-operation-result-aware-source-selection:trace',
  ),
};

/**
 * Assigns sources to the patterns of a query from the solutions of a rewritten query over a summary (result-aware
 * source selection), with the strategy of FedUP or of SASS, and builds the plan of the shared actor.
 *
 * When the summary is not given in the context, a query uses an operation that the source selection does not
 * handle, or a single source is queried, it assigns every source to every pattern, as its parent does. A summary
 * that is given but cannot be loaded is an error, never a fallback, so that a wrong path cannot silently turn the
 * engine into the exhaustive one.
 */
export class ActorOptimizeQueryOperationResultAwareSourceSelection
  extends ActorOptimizeQueryOperationAssignSourcesExhaustive {
  public readonly strategy: string;
  public readonly refine: boolean;
  public readonly conditions: boolean;
  public readonly ask: boolean;
  public readonly plan: string;
  public readonly granularity: string;

  public constructor(args: IActorOptimizeQueryOperationResultAwareSourceSelectionArgs) {
    super(args);
    this.strategy = args.strategy;
    this.refine = args.refine;
    this.conditions = args.conditions;
    this.ask = args.ask;
    this.plan = args.plan;
    this.granularity = args.granularity;
  }

  public override async run(action: IActionOptimizeQueryOperation): Promise<IActorOptimizeQueryOperationOutput> {
    const start = performance.now();
    const summary = action.context.get(KeysResultAwareSourceSelection.summary);
    const sources = action.context.get(KeysQueryOperation.querySources) ?? [];
    const statistics = action.context.get(KeysResultAwareSourceSelection.statistics);
    const analyzed = QueryAnalysis.analyze(action.operation);
    let fallback: string | undefined;
    if (summary === undefined) {
      fallback = 'no summary';
    } else if (sources.length < 2) {
      fallback = 'fewer than two sources';
    } else if (isError(analyzed)) {
      fallback = analyzed.error;
    }
    if (fallback !== undefined || isError(analyzed)) {
      statistics?.push({
        strategy: this.strategy,
        fallback,
        planningTime: performance.now() - start,
        patterns: isError(analyzed) ? 0 : analyzed.value.patterns.length,
        assignments: 0,
        patternSources: 0,
      });
      return super.run(action);
    }
    const analysis = analyzed.value;
    const strategy = this.createStrategy(summary!, action.context.get(KeysResultAwareSourceSelection.trace) ?? false);
    if (isError(strategy)) {
      throw strategy.error;
    }
    const selection = await strategy.value.select(action.operation, analysis, sources, action.context);
    if (isError(selection)) {
      throw selection.error;
    }
    const { assignments, statistics: counters, trace } = selection.value;
    const factory = new AlgebraFactory(action.context.getSafe(KeysInitQuery.dataFactory));
    if (this.plan !== 'assignments' && this.plan !== 'sources') {
      throw new Error(`unknown plan ${this.plan}`);
    }
    const operation = new PlanBuilder(factory, analysis, sources, this.plan).build(action.operation, assignments);
    const selected = analysis.patterns.map((_, index) => [ ...new Set(assignments
      .map(assignment => assignment[index])
      .filter(source => source !== undefined)
      // A strategy only assigns sources with a URL, which name the graphs of its summary.
      .map(source => sourceUrl(sources[source])!)) ].sort());
    statistics?.push({
      strategy: this.strategy,
      plan: this.plan,
      planningTime: performance.now() - start,
      patterns: analysis.patterns.length,
      assignments: assignments.length,
      patternSources: selected.reduce((sum, urls) => sum + urls.length, 0),
      selectedSources: Object.fromEntries(analysis.patterns.map((pattern, index) => [
        [ pattern.subject, pattern.predicate, pattern.object ].map(sparqlTerm).join(' '),
        selected[index],
      ])),
      ...counters,
      ...trace === undefined ? {} : { pruning: trace },
    });
    return { operation, context: action.context.delete(KeysInitQuery.queryString) };
  }

  /** The strategy of the configuration, or an error for an unknown one. */
  public createStrategy(summary: string, trace: boolean): Result<ISourceSelectionStrategy> {
    switch (this.strategy) {
      case 'fedup':
        if (this.granularity !== 'authority' && this.granularity !== 'path') {
          return error(new Error(`unknown summary granularity ${this.granularity}`));
        }
        return result(new FedUpStrategy(summary, trace, this.ask, this.granularity));
      case 'sass':
        return result(new SassStrategy(summary, {
          refine: this.refine,
          conditions: this.conditions,
          ask: this.ask,
          trace,
        }));
      default:
        return error(new Error(`unknown source selection strategy ${this.strategy}`));
    }
  }
}

export interface IActorOptimizeQueryOperationResultAwareSourceSelectionArgs extends IActorOptimizeQueryOperationArgs {
  /**
   * The strategy: `fedup` or `sass`.
   * @default {sass}
   */
  strategy: string;
  /**
   * SASS: whether to run stage S2, over the refined LCGs.
   * @default {true}
   */
  refine: boolean;
  /**
   * SASS: whether to run stage S3, the conditions on the constants, the split variables and the filters.
   * @default {true}
   */
  conditions: boolean;
  /**
   * Whether to send the query-time ASK queries of FedUP before the selection (`QueryTimeAsk`): every pattern with
   * one IRI and one variable as subject and object is restricted to the endpoints that have a match.
   * @default {false}
   */
  ask: boolean;
  /**
   * The plan built from the assignments (\`PlanBuilder\`): \`assignments\`, the union over the assignments of their
   * plans, as FedUP does, or \`sources\`, the plan of the query with every pattern sent to the union of its sources.
   * @default {assignments}
   */
  plan: string;
  /**
   * FedUP: how its summary summarizes the IRIs, and thus the constants of a query: \`authority\`, as FedUP does, or
   * \`path\`, by authority and first path segment (the summary built with \`--granularity path\`).
   * @default {authority}
   */
  granularity: string;
}
