import type { IActionContext, IQuerySourceWrapper } from '@comunica/types';
import { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import { termToString } from 'rdf-string';
import type { SafePromise } from 'result-interface';
import { isError, result } from 'result-interface';
import type { Range } from './ConditionChecker';
import { ConditionChecker, expressionVariables } from './ConditionChecker';
import type { ISourceSelection, ISourceSelectionStrategy } from './ISourceSelectionStrategy';
import { assignmentKey, sourceIndexes } from './ISourceSelectionStrategy';
import { LcgSummary } from './LcgSummary';
import type { Assignment } from './PlanBuilder';
import type { QueryAnalysis } from './QueryAnalysis';
import { askPatterns } from './QueryTimeAsk';
import type { Position } from './SummaryQuery';
import { graphVariable, sparqlTerm, summaryQuery, variableName } from './SummaryQuery';
import { evaluate, evaluateEach } from './SummaryStore';
import { expressionString, PruningTrace, RemovalLog } from './Trace';

export interface ISassOptions {
  /** Whether to run the second stage, over the refined LCGs. */
  refine: boolean;
  /** Whether to run the third stage, the conditions removed by the rewriting. */
  conditions: boolean;
  /**
   * Whether to send the query-time ASK queries of FedUP first (\`QueryTimeAsk\`): every pattern asked about is then
   * restricted, in every stage, to the endpoints that may have a match, and to the LCGs of these endpoints.
   */
  ask?: boolean;
  /** Whether to record what each stage prunes. */
  trace?: boolean;
}

/** An occurrence of a variable or a constant of the query in the rewritten query `Q'`. */
interface Occurrence {
  /** The variable of `Q'`. */
  name: string;
  pattern: number;
}

/**
 * The rewritten query `Q'` (paper, §"Shape-aware source selection"): every constant `c` in subject or object
 * position becomes a variable `x_c`; every object occurrence of a variable (including `x_c`) becomes a fresh variable
 * when the variable is never a subject, or when it is not a subject in the block of the occurrence or an enclosing
 * one (\`QueryAnalysis.blocks\`) and has another such occurrence; filters are removed by the summary query.
 */
export class Rewriting {
  /** The variable of `Q'` at each (pattern, position), or undefined for a constant predicate. */
  public readonly names: Map<string, string> = new Map();
  /** The occurrences of each variable of `Q`, by name. */
  public readonly variables = new Map<string, Occurrence[]>();
  /** The occurrences of each constant `c`, with `c`. */
  public readonly constants: { term: RDF.Term; occurrences: Occurrence[] }[] = [];
  /** The patterns of \`Q\`, by index. */
  public readonly patterns: readonly Algebra.Pattern[];

  public constructor(analysis: QueryAnalysis) {
    this.patterns = analysis.patterns;
    const constantIds = new Map<string, number>();
    const key = (term: RDF.Term, position: Position): string | undefined => {
      if (term.termType === 'Variable' || term.termType === 'BlankNode') {
        return `v${variableName(term)}`;
      }
      if (position === 'predicate') {
        return undefined;
      }
      const id = termToString(term);
      if (!constantIds.has(id)) {
        constantIds.set(id, constantIds.size);
        this.constants.push({ term, occurrences: []});
      }
      return `c${constantIds.get(id)}`;
    };
    // An object occurrence of a term is *covered* when the term is a subject in the block of the occurrence or an
    // enclosing one: every solution matching the occurrence then matches a pattern with the term as subject, whose
    // region the object contains. The uncovered occurrences of a term that is a subject elsewhere (in an OPTIONAL
    // operand or another UNION branch) may bind a literal, represented by different identifiers in different
    // patterns, so they are split when there are at least two of them; a single one is kept, joining the patterns
    // where the term is a subject.
    const subjectBlocks = new Map<string, number[]>();
    for (const [ index, pattern ] of analysis.patterns.entries()) {
      const id = key(pattern.subject, 'subject')!;
      subjectBlocks.set(id, [ ...subjectBlocks.get(id) ?? [], analysis.blocks[index] ]);
    }
    const covered = (id: string, index: number): boolean => (subjectBlocks.get(id) ?? [])
      .some(block => analysis.encloses(block, analysis.blocks[index]));
    const uncovered = new Map<string, number>();
    for (const [ index, pattern ] of analysis.patterns.entries()) {
      const id = key(pattern.object, 'object');
      if (id !== undefined && !covered(id, index)) {
        uncovered.set(id, (uncovered.get(id) ?? 0) + 1);
      }
    }
    const isSubject = (id: string, index: number): boolean => subjectBlocks.has(id) &&
      (covered(id, index) || uncovered.get(id) === 1);
    for (const [ index, pattern ] of analysis.patterns.entries()) {
      for (const [ position, term ] of <[Position, RDF.Term][]> [
        [ 'subject', pattern.subject ],
        [ 'predicate', pattern.predicate ],
        [ 'object', pattern.object ],
      ]) {
        const id = key(term, position);
        if (id === undefined) {
          continue;
        }
        const base = id.startsWith('v') ? id.slice(1) : `__c${id.slice(1)}`;
        const name = position === 'object' && !isSubject(id, index) ? `__o${index}` : base;
        this.names.set(`${index} ${position}`, name);
        const occurrence = { name, pattern: index };
        if (id.startsWith('v')) {
          this.variables.set(id.slice(1), [ ...this.variables.get(id.slice(1)) ?? [], occurrence ]);
        } else {
          this.constants[Number(id.slice(1))].occurrences.push(occurrence);
        }
      }
    }
  }

  /** The term of `Q'` at a position of a pattern, in SPARQL syntax. */
  public term(term: RDF.Term, position: Position, pattern: number): string {
    const name = this.names.get(`${pattern} ${position}`);
    return name === undefined ? sparqlTerm(term) : `?${name}`;
  }

  /**
   * The variables of `Q'` that the third stage reads: the occurrences of the variables split into several fresh
   * variables, and of the variables of the filters. The solutions over the LCGs are projected on them and on the
   * graph variables, which keeps every distinct outcome of the conditions. The occurrences of the constants are
   * not among them: their condition `z_{x_c} = c` is checked by the restrictions of the summary query
   * (`representations`), and selecting them would multiply the solutions by the terms each may take.
   */
  public conditionVariables(filters: readonly MandatoryFilter[]): string[] {
    const names = new Set<string>();
    const filtered = new Set(filters.flatMap(filter => expressionVariables(filter.expression)));
    for (const [ variable, occurrences ] of this.variables) {
      if (filtered.has(variable) || new Set(occurrences.map(occurrence => occurrence.name)).size > 1) {
        for (const occurrence of occurrences) {
          names.add(occurrence.name);
        }
      }
    }
    return [ ...names ].sort();
  }

  /** The subject of a pattern in `Q'`, which condition (ii) compares. */
  public subject(pattern: number): string {
    return this.names.get(`${pattern} subject`)!;
  }
}

/**
 * What a stage over the LCGs kept, accumulated over its solutions as they are produced: the solutions are never all
 * held in memory, since the solutions of a query over the LCGs can be millions for a few distinct assignments.
 */
interface IStagePass {
  /** The number of solutions kept by condition (ii). */
  solutions: number;
  /** The distinct assignments of the solutions kept by condition (ii), in order. */
  assignments: Map<string, Assignment>;
  /** The distinct assignments of the solutions also kept by the third stage, when it ran in this pass. */
  kept: Map<string, Assignment>;
  /** The number of solutions refuted by the third stage. */
  refuted: number;
  /** The refined LCGs of the LCGs of each pattern in the kept solutions, when collected for the second stage. */
  allowed: Set<string>[];
  /** For the trace: the pairs of every assignment before condition (ii), and the removals of each condition. */
  expanded: Set<string>;
  conditionTwo?: RemovalLog;
  conditions?: RemovalLog;
}

/** What every stage of a selection reads. */
interface IStageInput {
  operation: Algebra.Operation;
  analysis: QueryAnalysis;
  rewriting: Rewriting;
  summary: LcgSummary;
  indexes: Map<string, number>;
  checker: ConditionChecker;
  filters: MandatoryFilter[];
  variables: string[];
  constants: RestrictedConstant[];
  /** For each pattern asked about by the ASK step, the endpoints that may have a match. */
  asked: Map<number, Set<number>>;
  trace?: PruningTrace;
}

/** A solution `(μ, λ)` of `Q'` over the LCGs: μ, and the LCG of every pattern it binds. */
interface LcgSolution {
  bindings: RDF.Bindings;
  lcgs: (string | undefined)[];
}

/**
 * The source selection of SASS: the solutions of the rewritten query over the coarse LCGs (S1), over the refined
 * LCGs of the shapes they use (S2), and those whose removed conditions may hold (S3).
 *
 * Conditions (ii) and the third stage only constrain mandatory patterns, those outside every OPTIONAL: the
 * solutions over the LCGs of a query with OPTIONAL bind its optional part whenever the LCGs allow it, so that
 * pruning such a solution because of its optional part would lose the answers in which that part is unmatched.
 */
export class SassStrategy implements ISourceSelectionStrategy {
  private static readonly summaries = new Map<string, SafePromise<LcgSummary>>();

  public constructor(private readonly folder: string, private readonly options: ISassOptions) {}

  public async select(
    operation: Algebra.Operation,
    analysis: QueryAnalysis,
    sources: readonly IQuerySourceWrapper[],
    context: IActionContext,
  ): SafePromise<ISourceSelection> {
    const trace = this.options.trace ? new PruningTrace(analysis, sources) : undefined;
    const fresh = !SassStrategy.summaries.has(this.folder);
    const began = performance.now();
    const loaded = await this.summary();
    const loadTime = performance.now() - began;
    if (isError(loaded)) {
      return loaded;
    }
    const summary = loaded.value;
    const rewriting = new Rewriting(analysis);
    const indexes = sourceIndexes(sources);
    const filters = mandatoryFilters(operation, analysis);
    const variables = this.options.conditions ? rewriting.conditionVariables(filters) : [];
    // The selection that loads the summary (for a shape index, builds the LCGs) records how long it took.
    const statistics: Record<string, number> = fresh ? { summaryLoadTime: loadTime } : {};

    const checker = new ConditionChecker(summary);
    const constants = this.options.conditions ? representations(rewriting, summary, checker) : [];
    // The ASK step, by source index: an ASK query that fails keeps its endpoint.
    const asked = new Map<number, Set<number>>();
    if (this.options.ask) {
      const answers = await askPatterns(analysis, sources, context);
      for (const [ pattern, urls ] of answers.asked) {
        asked.set(pattern, new Set(urls.map(url => indexes.get(url)!)));
      }
      statistics.askQueries = answers.asked.size * sources.length;
      statistics.askErrors = answers.errors;
    }
    const input: IStageInput = {
      operation,
      analysis,
      rewriting,
      summary,
      indexes,
      checker,
      filters,
      variables,
      constants,
      asked,
      trace,
    };
    // The third stage checks each solution of the last stage over the LCGs as it is produced.
    const { conditions, refine } = this.options;
    const s1 = await this.pass(summary.coarse, input, conditions && !refine, refine);
    if (trace) {
      let before = trace.exhaustive();
      if (this.options.ask) {
        const removed = new Set([ ...asked ].flatMap(([ pattern, kept ]) => sources.map((_, source) => source)
          .filter(source => !kept.has(source)).map(source => trace.pair(pattern, source))));
        const afterAsk = new Set([ ...before ].filter(pair => !removed.has(pair)));
        trace.stage('ask', before, afterAsk, [], 'ask');
        before = afterAsk;
      }
      const pruned = await this.constantPruning(summary, rewriting, constants, indexes, trace);
      this.traceExpansion(trace, 's1', before, s1, pair => pruned.get(pair) ?? 'summary');
    }
    statistics.s1Solutions = s1.solutions;
    statistics.s1Assignments = s1.assignments.size;

    let s2 = s1;
    if (refine) {
      s2 = await this.pass(summary.refined, input, conditions, false, s1.allowed);
      this.traceExpansion(trace, 's2', trace?.pairs(s1.assignments.values()), s2, 'refined LCGs');
    }
    statistics.s2Solutions = s2.solutions;
    statistics.s2Assignments = s2.assignments.size;

    const kept = [ ...s2.kept.values() ];
    if (trace && conditions) {
      trace.stage('s3', trace.pairs(s2.assignments.values()), trace.pairs(kept), s2.conditions!, 's3');
    }
    statistics.s3Assignments = kept.length;
    statistics.s3RemovedSolutions = s2.refuted;
    return result({ assignments: kept, statistics, ...trace ? { trace: trace.result() } : {}});
  }

  /**
   * Records a stage computing solutions over LCGs, from the pairs `before`: the pairs of the solutions it found
   * (the stage proper, whose removed pairs take `cause`), then condition (ii) on them.
   */
  private traceExpansion(
    trace: PruningTrace | undefined,
    name: string,
    before: Set<string> | undefined,
    pass: IStagePass,
    cause: string | ((pair: string) => string),
  ): void {
    if (trace === undefined || before === undefined) {
      return;
    }
    trace.stage(name, before, pass.expanded, [], cause);
    trace.stage(`${name}-conditionTwo`, pass.expanded, trace.pairs(pass.assignments.values()), pass.conditionTwo!, 'conditionTwo');
  }

  /**
   * The pairs that the condition \`x_c = c\` removes, with their cause. The condition restricts \`x_c\` within the
   * summary query of S1, so its pruning is measured separately: a pattern with a constant is evaluated alone over
   * the coarse LCGs, without and with the restriction, and the pairs found only without it are attributed to the
   * constant.
   */
  private async constantPruning(
    summary: LcgSummary,
    rewriting: Rewriting,
    constants: RestrictedConstant[],
    indexes: Map<string, number>,
    trace: PruningTrace,
  ): Promise<Map<string, string>> {
    const pruned = new Map<string, string>();
    for (const [ index, constant ] of constants.entries()) {
      const cause = `s3:constant ${sparqlTerm(rewriting.constants[index].term)}`;
      for (const occurrence of constant.occurrences) {
        const pattern = rewriting.patterns[occurrence.pattern];
        const triple = (<Position[]> [ 'subject', 'predicate', 'object' ])
          .map(position => rewriting.term(pattern[position], position, occurrence.pattern)).join(' ');
        const sources = async(filter: string): Promise<Set<string>> => {
          const graphs = await evaluate(summary.coarse, `SELECT DISTINCT ?__g WHERE { GRAPH ?__g { ${triple} } ${filter} }`);
          return new Set(graphs.flatMap(bindings => summary.lcgs.get(bindings.get('__g')!.value)!.endpoints)
            .map(endpoint => indexes.get(endpoint))
            .filter(source => source !== undefined)
            .map(source => trace.pair(occurrence.pattern, source)));
        };
        const restricted = await sources(`FILTER(?${occurrence.name} IN (${constant.terms.join(', ')}))`);
        for (const pair of await sources('')) {
          if (!restricted.has(pair) && !pruned.has(pair)) {
            pruned.set(pair, cause);
          }
        }
      }
    }
    return pruned;
  }

  /** The LCGs of the folder, loaded once; a failed load is not cached. */
  private async summary(): SafePromise<LcgSummary> {
    let summary = SassStrategy.summaries.get(this.folder);
    if (summary === undefined) {
      summary = LcgSummary.load(this.folder);
      SassStrategy.summaries.set(this.folder, summary);
    }
    const loaded = await summary;
    if (isError(loaded)) {
      SassStrategy.summaries.delete(this.folder);
    }
    return loaded;
  }

  /**
   * A stage over a store of LCGs: the solutions of `Q'` restricted per pattern to `allowed` LCGs, each checked as
   * it is produced by condition (ii), then, when `refute`, by the third stage. When `collect`, the refined LCGs of
   * the kept solutions are gathered for the second stage.
   */
  private async pass(
    store: LcgSummary['coarse'],
    input: IStageInput,
    refute: boolean,
    collect: boolean,
    allowed?: Set<string>[],
  ): Promise<IStagePass> {
    const { analysis, rewriting, constants, summary, trace } = input;
    const pass: IStagePass = {
      solutions: 0,
      assignments: new Map(),
      kept: new Map(),
      refuted: 0,
      allowed: analysis.patterns.map(() => new Set<string>()),
      expanded: new Set(),
      ...trace ? { conditionTwo: new RemovalLog(trace), conditions: new RemovalLog(trace) } : {},
    };
    const query = summaryQuery(input.operation, analysis, {
      term: (term, position, pattern) => rewriting.term(term, position, pattern),
      graphs: pattern => this.graphs(allowed === undefined ? 'coarse' : 'refined', input, pattern, allowed?.[pattern]),
      restrictions: pattern => constants.flatMap(({ occurrences, terms }) => occurrences
        .filter(occurrence => occurrence.pattern === pattern)
        .map(occurrence => <[string, string[]]> [ occurrence.name, terms ])),
    }, input.variables);
    await evaluateEach(store, query, (bindings) => {
      const solution: LcgSolution = {
        bindings,
        lcgs: analysis.patterns.map((_, index) => bindings.get(graphVariable(index))?.value),
      };
      const valid = this.expand(solution, input, pass);
      if (valid.length === 0) {
        return;
      }
      pass.solutions++;
      for (const assignment of valid) {
        pass.assignments.set(assignmentKey(assignment), assignment);
      }
      if (collect) {
        for (const [ index, lcg ] of solution.lcgs.entries()) {
          for (const refined of lcg === undefined ? [] : summary.refinements.get(lcg)!) {
            pass.allowed[index].add(refined);
          }
        }
      }
      const cause = refute ?
        this.refutation(solution, input.checker, input.filters, analysis, rewriting) :
        undefined;
      if (cause === undefined) {
        for (const assignment of valid) {
          pass.kept.set(assignmentKey(assignment), assignment);
        }
      } else {
        pass.refuted++;
        for (const assignment of valid) {
          pass.conditions?.add({ assignment, cause });
        }
      }
    });
    return pass;
  }

  /**
   * The LCGs of the store that a pattern may be matched in, or undefined for every LCG: those \`allowed\` by the
   * previous stage, and, for a pattern asked about by the ASK step, those with an endpoint that may have a match.
   * The restriction is part of the summary query, so that an OPTIONAL pattern that no endpoint has stays unmatched,
   * as in the data, instead of removing the solution.
   */
  private graphs(
    level: 'coarse' | 'refined',
    input: IStageInput,
    pattern: number,
    allowed: Set<string> | undefined,
  ): string[] | undefined {
    const endpoints = input.asked.get(pattern);
    if (endpoints === undefined) {
      return allowed === undefined ? undefined : [ ...allowed ].sort();
    }
    const candidates = allowed ??
      [ ...input.summary.lcgs.values() ].filter(lcg => lcg.level === level).map(lcg => lcg.iri);
    return [ ...candidates ].filter(lcg => input.summary.lcgs.get(lcg)!.endpoints
      .some(endpoint => endpoints.has(input.indexes.get(endpoint)!))).sort();
  }

  /**
   * The assignments of a solution `(μ, λ)` kept by condition (ii): each LCG `ℓ` of a pattern is expanded to the
   * endpoints `E(ℓ)` that are sources of the query, and condition (ii) is checked on the mandatory patterns.
   */
  private expand(solution: LcgSolution, input: IStageInput, pass: IStagePass): Assignment[] {
    const { analysis, rewriting, summary, indexes, asked, trace } = input;
    let expanded: (number | undefined)[][] = [[]];
    for (const [ pattern, lcg ] of solution.lcgs.entries()) {
      // An LCG shared by several endpoints is expanded to those that the ASK step kept only.
      const endpoints = lcg === undefined ?
          [ undefined ] :
        summary.lcgs.get(lcg)!.endpoints.map(endpoint => indexes.get(endpoint))
          .filter(source => source !== undefined && (asked.get(pattern)?.has(source) ?? true));
      expanded = expanded.flatMap(prefix => endpoints.map(endpoint => [ ...prefix, endpoint ]));
    }
    const valid: Assignment[] = [];
    for (const assignment of expanded) {
      if (trace) {
        for (const pair of trace.pairs([ assignment ])) {
          pass.expanded.add(pair);
        }
      }
      const conflict = conditionTwo(assignment, solution.lcgs, analysis, rewriting);
      if (conflict === undefined) {
        valid.push(assignment);
      } else {
        pass.conditionTwo?.add({ assignment, cause: `conditionTwo ${conflict[0]} ${conflict[1]}` });
      }
    }
    return valid;
  }

  /** The third stage for one solution: the first removed condition that certainly fails, or undefined. */
  private refutation(
    solution: LcgSolution,
    checker: ConditionChecker,
    filters: MandatoryFilter[],
    analysis: QueryAnalysis,
    rewriting: Rewriting,
  ): string | undefined {
    const bound = (occurrence: Occurrence): boolean => analysis.mandatory[occurrence.pattern] &&
      solution.lcgs[occurrence.pattern] !== undefined;
    const range = (occurrence: Occurrence): Range => checker.range(solution.bindings.get(occurrence.name)!);
    // The constraints z_{x_c} = c hold already: the summary query restricts every occurrence of x_c to the terms
    // whose range may contain c (\`representations\`), and their pruning is traced by \`constantPruning\`.
    // The equalities between the fresh variables of a same variable.
    for (const [ variable, occurrences ] of rewriting.variables) {
      if (new Set(occurrences.map(occurrence => occurrence.name)).size < 2) {
        // A variable that is not split is equal to itself.
        continue;
      }
      const ranges = occurrences.filter(bound).map(range);
      if (ranges.some((left, index) => ranges.slice(index + 1).some(right => !checker.mayIntersect(left, right)))) {
        return `s3:equality ?${variable}`;
      }
    }
    // The filters, when all their variables are bound by mandatory patterns of their scope.
    for (const filter of filters) {
      const ranges = new Map<string, Range[]>();
      for (const variable of expressionVariables(filter.expression)) {
        ranges.set(variable, (rewriting.variables.get(variable) ?? [])
          .filter(occurrence => filter.scope.has(occurrence.pattern) && bound(occurrence))
          .map(range));
      }
      if (checker.filter(filter.expression, ranges) === 'false') {
        return `s3:filter ${expressionString(filter.expression)}`;
      }
    }
    return undefined;
  }
}

interface RestrictedConstant {
  occurrences: Occurrence[];
  /** The terms of the LCGs that may represent the constant, in SPARQL syntax. */
  terms: string[];
}

/**
 * The condition `z_{x_c} = c` of the third stage, evaluated before the solutions over the LCGs are enumerated:
 * every occurrence of `x_c` is restricted to the terms of the LCGs whose range may contain `c` (its region, the
 * identifiers whose constraint may admit it, and `c` itself as an allowed value). It filters single matches of a
 * pattern, which is sound inside OPTIONAL too, and keeps the enumeration from multiplying the matches of `x_c`
 * that the third stage would remove anyway.
 */
function representations(rewriting: Rewriting, summary: LcgSummary, checker: ConditionChecker): RestrictedConstant[] {
  const candidates: Range[] = [
    ...[ ...summary.regionShapes.keys() ].map(region => <Range> { kind: 'region', region }),
    ...[ ...summary.identifiers.entries() ].map(([ , options ]) => <Range> { kind: 'identifier', options }),
  ];
  const iris = [ ...summary.regionShapes.keys(), ...summary.identifiers.keys() ];
  return rewriting.constants.map(({ term, occurrences }) => ({
    occurrences,
    terms: [
      ...iris.filter((_, index) => checker.mayContain(candidates[index], term)).map(iri => `<${iri}>`),
      sparqlTerm(term),
    ],
  }));
}

/**
 * Condition (ii): two mandatory patterns with the same subject in `Q'` sent to the same endpoint use the same
 * LCG.
 */
function conditionTwo(
  assignment: Assignment,
  lcgs: (string | undefined)[],
  analysis: QueryAnalysis,
  rewriting: Rewriting,
): [number, number] | undefined {
  const chosen = new Map<string, { lcg: string; pattern: number }>();
  for (const [ index, lcg ] of lcgs.entries()) {
    if (lcg === undefined || !analysis.mandatory[index]) {
      continue;
    }
    const key = `${rewriting.subject(index)} ${assignment[index]}`;
    const previous = chosen.get(key);
    if (previous !== undefined && previous.lcg !== lcg) {
      return [ previous.pattern, index ];
    }
    chosen.set(key, { lcg, pattern: index });
  }
  return undefined;
}

interface MandatoryFilter {
  expression: Algebra.Expression;
  /** The patterns that certainly bind the variables of the filter in its scope. */
  scope: Set<number>;
}

/** The filters outside every OPTIONAL, with the key patterns of their input. */
function mandatoryFilters(operation: Algebra.Operation, analysis: QueryAnalysis): MandatoryFilter[] {
  const filters: MandatoryFilter[] = [];
  const visit = (current: Algebra.Operation): void => {
    switch (current.type) {
      case Algebra.Types.FILTER: {
        const filter = <Algebra.Filter> current;
        filters.push({ expression: filter.expression, scope: new Set(analysis.keyPatterns(filter.input)) });
        visit(filter.input);
        return;
      }
      case Algebra.Types.LEFT_JOIN:
        visit((<Algebra.LeftJoin> current).input[0]);
        return;
      case Algebra.Types.JOIN:
      case Algebra.Types.UNION:
        for (const input of (<Algebra.Multi> current).input) {
          visit(input);
        }
        return;
      case Algebra.Types.PATTERN:
      case Algebra.Types.BGP:
      case Algebra.Types.VALUES:
        return;
      default:
        visit((<Algebra.Single> current).input);
    }
  };
  visit(operation);
  return filters;
}
