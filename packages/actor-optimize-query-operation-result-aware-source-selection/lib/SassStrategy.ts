import type { IActionContext, IQuerySourceWrapper } from '@comunica/types';
import { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import { termToString } from 'rdf-string';
import type { SafePromise } from 'result-interface';
import { isError, result } from 'result-interface';
import type { Range } from './ConditionChecker';
import { ConditionChecker, expressionVariables } from './ConditionChecker';
import type { ISourceSelection, ISourceSelectionStrategy } from './ISourceSelectionStrategy';
import { distinctAssignments, sourceIndexes } from './ISourceSelectionStrategy';
import { LcgSummary } from './LcgSummary';
import type { Assignment } from './PlanBuilder';
import type { QueryAnalysis } from './QueryAnalysis';
import type { Position } from './SummaryQuery';
import { graphVariable, sparqlTerm, summaryQuery, variableName } from './SummaryQuery';
import { evaluate } from './SummaryStore';
import type { IRemoval } from './Trace';
import { expressionString, PruningTrace } from './Trace';

export interface ISassOptions {
  /** Whether to run the second stage, over the refined LCGs. */
  refine: boolean;
  /** Whether to run the third stage, the conditions removed by the rewriting. */
  conditions: boolean;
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
 * position becomes a variable `x_c`; every variable (including `x_c`) that never occurs in subject position
 * becomes a fresh variable at each of its object occurrences; filters are removed by the summary query.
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
    const subjects = new Set(analysis.patterns.map(pattern => key(pattern.subject, 'subject')));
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
        const name = position === 'object' && !subjects.has(id) ? `__o${index}` : base;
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
   * The variables of `Q'` that the third stage reads: the occurrences of the constants, of the variables split
   * into several fresh variables, and of the variables of the filters. The solutions over the LCGs are projected
   * on them and on the graph variables, which keeps every distinct outcome of the conditions.
   */
  public conditionVariables(filters: readonly MandatoryFilter[]): string[] {
    const names = new Set<string>();
    for (const constant of this.constants) {
      for (const occurrence of constant.occurrences) {
        names.add(occurrence.name);
      }
    }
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

/** The solutions kept by condition (ii) with their assignments, and, for the trace, every assignment before it. */
interface IExpansion {
  solutions: LcgSolution[];
  assignments: Assignment[][];
  expanded: Assignment[];
  removals: IRemoval[];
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
    _context: IActionContext,
  ): SafePromise<ISourceSelection> {
    const trace = this.options.trace ? new PruningTrace(analysis, sources) : undefined;
    const fresh = !SassStrategy.summaries.has(this.folder);
    const began = performance.now();
    const loaded = await this.summary();
    const loadMilliseconds = performance.now() - began;
    if (isError(loaded)) {
      return loaded;
    }
    const summary = loaded.value;
    const rewriting = new Rewriting(analysis);
    const indexes = sourceIndexes(sources);
    const filters = mandatoryFilters(operation, analysis);
    const variables = this.options.conditions ? rewriting.conditionVariables(filters) : [];
    // The selection that loads the summary (for a shape index, builds the LCGs) records how long it took.
    const statistics: Record<string, number> = fresh ? { summaryLoadMilliseconds: loadMilliseconds } : {};

    const checker = new ConditionChecker(summary);
    const constants = this.options.conditions ? representations(rewriting, summary, checker) : [];
    const s1 = await this.solutions(summary.coarse, operation, analysis, rewriting, variables, constants);
    const kept1 = this.expandAll(s1, summary, analysis, rewriting, indexes);
    if (trace) {
      const pruned = await this.constantPruning(summary, rewriting, constants, indexes, trace);
      this.traceExpansion(trace, 's1', trace.exhaustive(), kept1, pair => pruned.get(pair) ?? 'summary');
    }
    statistics.s1Solutions = kept1.solutions.length;
    statistics.s1Assignments = distinctAssignments(kept1.assignments.flat()).length;

    let kept2 = kept1;
    if (this.options.refine) {
      const allowed = analysis.patterns.map(() => new Set<string>());
      for (const solution of kept1.solutions) {
        for (const [ index, lcg ] of solution.lcgs.entries()) {
          for (const refined of lcg === undefined ? [] : summary.refinements.get(lcg)!) {
            allowed[index].add(refined);
          }
        }
      }
      const s2 = await this.solutions(summary.refined, operation, analysis, rewriting, variables, constants, allowed);
      kept2 = this.expandAll(s2, summary, analysis, rewriting, indexes);
      this.traceExpansion(trace, 's2', trace?.pairs(kept1.assignments.flat()), kept2, 'refined LCGs');
    }
    statistics.s2Solutions = kept2.solutions.length;
    statistics.s2Assignments = distinctAssignments(kept2.assignments.flat()).length;

    let assignments = kept2.assignments;
    const removals: IRemoval[] = [];
    if (this.options.conditions) {
      assignments = kept2.solutions.map((solution, index) => {
        const cause = this.refutation(solution, checker, filters, analysis, rewriting);
        if (cause === undefined) {
          return kept2.assignments[index];
        }
        removals.push(...kept2.assignments[index].map(assignment => ({ assignment, cause })));
        return [];
      });
    }
    const kept = distinctAssignments(assignments.flat());
    if (trace && this.options.conditions) {
      trace.stage('s3', trace.pairs(kept2.assignments.flat()), trace.pairs(kept), removals, 's3');
    }
    statistics.s3Assignments = kept.length;
    statistics.s3RemovedSolutions = assignments.filter(found => found.length === 0).length;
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
    expansion: IExpansion,
    cause: string | ((pair: string) => string),
  ): void {
    if (trace === undefined || before === undefined) {
      return;
    }
    const found = trace.pairs(expansion.expanded);
    trace.stage(name, before, found, [], cause);
    trace.stage(`${name}-conditionTwo`, found, trace.pairs(expansion.assignments.flat()), expansion.removals, 'conditionTwo');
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

  /** `sols(Q')` over a store of LCGs, restricted per pattern to `allowed` LCGs, before condition (ii). */
  private async solutions(
    store: LcgSummary['coarse'],
    operation: Algebra.Operation,
    analysis: QueryAnalysis,
    rewriting: Rewriting,
    variables: string[],
    constants: RestrictedConstant[],
    allowed?: Set<string>[],
  ): Promise<LcgSolution[]> {
    const query = summaryQuery(operation, analysis, {
      term: (term, position, pattern) => rewriting.term(term, position, pattern),
      graphs: allowed === undefined ? undefined : pattern => [ ...allowed[pattern] ].sort(),
      restrictions: pattern => constants.flatMap(({ occurrences, terms }) => occurrences
        .filter(occurrence => occurrence.pattern === pattern)
        .map(occurrence => <[string, string[]]> [ occurrence.name, terms ])),
    }, variables);
    return (await evaluate(store, query)).map(bindings => ({
      bindings,
      lcgs: analysis.patterns.map((_, index) => bindings.get(graphVariable(index))?.value),
    }));
  }

  /**
   * The solutions `(μ, λ)` with their endpoints: each LCG `ℓ` of a pattern is expanded to the endpoints
   * `E(ℓ)` that are sources of the query, and condition (ii) is checked on the mandatory patterns.
   */
  private expandAll(
    solutions: LcgSolution[],
    summary: LcgSummary,
    analysis: QueryAnalysis,
    rewriting: Rewriting,
    indexes: Map<string, number>,
  ): IExpansion {
    const kept: LcgSolution[] = [];
    const assignments: Assignment[][] = [];
    const all: Assignment[] = [];
    const removals: IRemoval[] = [];
    for (const solution of solutions) {
      let expanded: (number | undefined)[][] = [[]];
      for (const lcg of solution.lcgs) {
        const endpoints = lcg === undefined ?
            [ undefined ] :
          summary.lcgs.get(lcg)!.endpoints.map(endpoint => indexes.get(endpoint))
            .filter(source => source !== undefined);
        expanded = expanded.flatMap(prefix => endpoints.map(endpoint => [ ...prefix, endpoint ]));
      }
      const valid: Assignment[] = [];
      for (const assignment of expanded) {
        all.push(assignment);
        const conflict = conditionTwo(assignment, solution.lcgs, analysis, rewriting);
        if (conflict === undefined) {
          valid.push(assignment);
        } else {
          removals.push({ assignment, cause: `conditionTwo ${conflict[0]} ${conflict[1]}` });
        }
      }
      if (valid.length > 0) {
        kept.push(solution);
        assignments.push(valid);
      }
    }
    return { solutions: kept, assignments, expanded: all, removals };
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
