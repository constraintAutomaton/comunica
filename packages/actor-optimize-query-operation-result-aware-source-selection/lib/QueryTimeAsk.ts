import { KeysHttp } from '@comunica/context-entries';
import type { IActionContext, IQuerySourceWrapper } from '@comunica/types';
import type { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import type { SafePromise } from 'result-interface';
import { error, isError, result } from 'result-interface';
import { sourceUrl } from './ISourceSelectionStrategy';
import type { QueryAnalysis } from './QueryAnalysis';
import { sparqlTerm } from './SummaryQuery';

/**
 * The query-time ASK step of FedUP (`ASKParallel`), shared by the strategies: every pattern whose subject is a
 * variable and object an IRI, or the reverse, is sent as an ASK query to every endpoint, and is restricted to the
 * endpoints that answer true. It checks the constants of the query against the data, which no summary of bounded
 * size holds.
 *
 * An ASK query that fails keeps the endpoint (FedUP drops it), which keeps the selection sound.
 */
export interface IAsked {
  /** For each pattern asked about, by its index, the URLs of the endpoints that may have a match. */
  readonly asked: Map<number, string[]>;
  /** The ASK queries that failed. */
  readonly errors: number;
}

/** The endpoints that may have a match for every pattern that the ASK step asks about. */
export async function askPatterns(
  analysis: QueryAnalysis,
  sources: readonly IQuerySourceWrapper[],
  context: IActionContext,
): Promise<IAsked> {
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

/** Whether the ASK step asks about a pattern: a variable subject and an IRI object, or the reverse. */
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
