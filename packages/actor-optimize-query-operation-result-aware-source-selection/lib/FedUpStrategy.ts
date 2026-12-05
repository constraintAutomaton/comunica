import { KeysHttp } from '@comunica/context-entries';
import type { IActionContext, IQuerySourceWrapper } from '@comunica/types';
import type { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import type { SafePromise } from 'result-interface';
import { error, isError, result } from 'result-interface';
import { summarizeIri } from 'shex_to_summary';
import type { ISourceSelection, ISourceSelectionStrategy } from './ISourceSelectionStrategy';
import { assignmentKey, sourceIndexes, sourceUrl } from './ISourceSelectionStrategy';
import type { Assignment } from './PlanBuilder';
import type { QueryAnalysis } from './QueryAnalysis';
import { graphVariable, sparqlTerm, summaryQuery } from './SummaryQuery';
import { evaluateEach, isSummaryLoaded, loadSummary } from './SummaryStore';
import type { IPruningTrace } from './Trace';
import { PruningTrace } from './Trace';

/**
 * The source selection of FedUP (Aimonier-Davat et al., WWW 2024), ported from
 * https://github.com/GDD-Nantes/fedup (`FedUP#queryToFedQPL`):
 * - the summary is `ψ_h` with modulo 0 (`ModuloOnSuffix(0)`), one named graph per endpoint;
 * - every pattern whose subject is a variable and object an IRI, or the reverse (`ASKParallel`), is sent as an
 *   ASK query to every endpoint, and its graph variable is restricted to the endpoints that answer true
 *   (`AddFilterForAskedGraphs`);
 * - the constants of the patterns are summarized like the data, and the filters are removed;
 * - the assignments are the distinct solutions of the graph variables over the summary.
 *
 * One deviation: an ASK query that fails keeps the endpoint (FedUP drops it), which keeps the selection sound. The
 * failed ASK queries are counted in the statistics (`askErrors`).
 */
export class FedUpStrategy implements ISourceSelectionStrategy {
  public constructor(private readonly summaryPath: string, private readonly trace = false) {}

  public async select(
    operation: Algebra.Operation,
    analysis: QueryAnalysis,
    sources: readonly IQuerySourceWrapper[],
    context: IActionContext,
  ): SafePromise<ISourceSelection> {
    const fresh = !isSummaryLoaded(this.summaryPath);
    const began = performance.now();
    const store = await loadSummary(this.summaryPath);
    const loadTime = performance.now() - began;
    if (isError(store)) {
      return store;
    }
    const indexes = sourceIndexes(sources);
    const { asked, errors } = await this.ask(analysis, sources, context);
    const query = summaryQuery(operation, analysis, {
      term: (term, position) => position === 'predicate' ? sparqlTerm(term) : summarizedTerm(term),
      graphs: pattern => asked.get(pattern),
    });
    // The solutions are streamed and only their distinct assignments kept, as FedUP does (`querySummary().forEach`).
    let solutions = 0;
    const found = new Map<string, Assignment>();
    await evaluateEach(store.value, query, (solution) => {
      solutions++;
      const assignment = analysis.patterns.map((_, index) => {
        const graph = solution.get(graphVariable(index));
        return graph === undefined ? undefined : indexes.get(graph.value) ?? -1;
      });
      // A graph of the summary that is not a source of the query cannot be assigned.
      if (!assignment.includes(-1)) {
        found.set(assignmentKey(assignment), assignment);
      }
    });
    const assignments = [ ...found.values() ];
    return result({
      assignments,
      statistics: {
        // The selection that loads the summary records how long it took.
        ...fresh ? { summaryLoadTime: loadTime } : {},
        summarySolutions: solutions,
        askQueries: [ ...asked.values() ].length * sources.length,
        askErrors: errors,
      },
      ...this.trace ? { trace: this.traced(analysis, sources, asked, assignments) } : {},
    });
  }

  /** The pairs removed by the ASK queries, then by the summary. */
  private traced(
    analysis: QueryAnalysis,
    sources: readonly IQuerySourceWrapper[],
    asked: Map<number, string[]>,
    assignments: Assignment[],
  ): IPruningTrace {
    const trace = new PruningTrace(analysis, sources);
    const exhaustive = trace.exhaustive();
    const afterAsk = new Set([ ...exhaustive ].filter((pair) => {
      const [ pattern, url ] = [ Number(pair.slice(0, pair.indexOf(' '))), pair.slice(pair.indexOf(' ') + 1) ];
      return asked.get(pattern)?.includes(url) ?? true;
    }));
    trace.stage('ask', exhaustive, afterAsk, [], 'ask');
    trace.stage('summary', afterAsk, trace.pairs(assignments), [], 'summary');
    return trace.result();
  }

  /** The endpoints that have a match for every pattern that FedUP asks about. */
  private async ask(
    analysis: QueryAnalysis,
    sources: readonly IQuerySourceWrapper[],
    context: IActionContext,
  ): Promise<{ asked: Map<number, string[]>; errors: number }> {
    const fetch = context.get(KeysHttp.fetch) ?? globalThis.fetch;
    const asked = new Map<number, string[]>();
    let errors = 0;
    await Promise.all(analysis.patterns.map(async(pattern, index) => {
      if (!askable(pattern)) {
        return;
      }
      const query = `ASK { ${sparqlTerm(pattern.subject)} ${sparqlTerm(pattern.predicate)} ${sparqlTerm(pattern.object)} }`;
      const answers = await Promise.all(sources.map(async(source) => {
        const url = sourceUrl(source);
        if (url === undefined) {
          return [];
        }
        const answer = await askEndpoint(fetch, url, query);
        if (isError(answer)) {
          // A failed ASK query keeps the endpoint.
          errors++;
          return [ url ];
        }
        return answer.value ? [ url ] : [];
      }));
      asked.set(index, answers.flat());
    }));
    return { asked, errors };
  }
}

/** Whether FedUP asks about a pattern: a variable subject and an IRI object, or the reverse. */
export function askable(pattern: Algebra.Pattern): boolean {
  const variable = (term: RDF.Term): boolean => term.termType === 'Variable' || term.termType === 'BlankNode';
  return (variable(pattern.subject) && pattern.object.termType === 'NamedNode') ||
    (pattern.subject.termType === 'NamedNode' && variable(pattern.object));
}

/** The answer of an endpoint to an ASK query; it never rejects, and gives an error when the query fails. */
async function askEndpoint(fetch: typeof globalThis.fetch, url: string, query: string): SafePromise<boolean> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/sparql-results+json',
      },
      body: new URLSearchParams({ query }).toString(),
    });
    if (!response.ok) {
      return error(new Error(`${url} answered ${response.status}`));
    }
    return result((<{ boolean: boolean }> await response.json()).boolean);
  } catch (cause: unknown) {
    return error(<Error> cause);
  }
}

/**
 * A subject or object of a pattern, summarized as FedUP's `ModuloOnSuffix(0)` summarizes the data. The IRIs use the
 * `summarizeIri` of shex-to-summary, which builds the summary, so a constant is summarized exactly like the data.
 */
export function summarizedTerm(term: RDF.Term): string {
  switch (term.termType) {
    case 'NamedNode':
      return `<${summarizeIri(term.value)}>`;
    case 'Literal':
      return '"any"';
    default:
      return sparqlTerm(term);
  }
}
