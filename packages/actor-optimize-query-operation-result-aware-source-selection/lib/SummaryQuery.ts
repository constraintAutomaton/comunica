import { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import type { QueryAnalysis } from './QueryAnalysis';

export type Position = 'subject' | 'predicate' | 'object';

/**
 * How a strategy writes the terms of a pattern in the summary query, and which graphs a pattern may match.
 */
export interface ISummaryRewriting {
  /** The term in SPARQL syntax (a variable, an IRI or a literal). */
  term: (term: RDF.Term, position: Position, pattern: number) => string;
  /** The graphs (summary graph IRIs) a pattern may be matched in, or undefined for every graph. */
  graphs?: (pattern: number) => string[] | undefined;
  /**
   * Restrictions of the variables of a pattern to some terms (in SPARQL syntax), checked on each match of the
   * pattern alone, so that only matches that cannot represent a match in the data are removed.
   */
  restrictions?: (pattern: number) => [string, string[]][];
}

/** The variable holding the summary graph of a pattern. */
export function graphVariable(pattern: number): string {
  return `__g${pattern}`;
}

/**
 * The query over a summary whose solutions give the graphs of the patterns (FedUP's `ToQuadsTransform`): every
 * pattern `tp_i` becomes `GRAPH ?g_i { tp_i' }`, joins, unions and left joins are kept, and filters, bindings,
 * VALUES and solution modifiers are removed, which only adds solutions.
 *
 * @param operation The query, analyzed by `analysis`.
 * @param analysis The analysis of the query.
 * @param rewriting The terms of the rewritten patterns.
 * @param extra Variables selected besides the graph variables.
 */
export function summaryQuery(
  operation: Algebra.Operation,
  analysis: QueryAnalysis,
  rewriting: ISummaryRewriting,
  extra: readonly string[] = [],
): string {
  const variables = [ ...analysis.patterns.map((_, index) => graphVariable(index)), ...extra ];
  return `SELECT DISTINCT ${variables.map(variable => `?${variable}`).join(' ')} WHERE ${group(operation, analysis, rewriting)}`;
}

function group(operation: Algebra.Operation, analysis: QueryAnalysis, rewriting: ISummaryRewriting): string {
  switch (operation.type) {
    case Algebra.Types.PATTERN:
      return pattern(<Algebra.Pattern> operation, analysis, rewriting);
    case Algebra.Types.BGP:
      return `{ ${(<Algebra.Bgp> operation).patterns.map(member => pattern(member, analysis, rewriting)).join(' ')} }`;
    case Algebra.Types.JOIN:
      return `{ ${(<Algebra.Join> operation).input.map(input => group(input, analysis, rewriting)).join(' ')} }`;
    case Algebra.Types.UNION:
      return `{ ${(<Algebra.Union> operation).input.map(input => group(input, analysis, rewriting)).join(' UNION ')} }`;
    case Algebra.Types.LEFT_JOIN: {
      const [ left, right ] = (<Algebra.LeftJoin> operation).input;
      return `{ ${group(left, analysis, rewriting)} OPTIONAL ${group(right, analysis, rewriting)} }`;
    }
    case Algebra.Types.VALUES:
      return '{ }';
    default:
      return group((<Algebra.Single> operation).input, analysis, rewriting);
  }
}

function pattern(operation: Algebra.Pattern, analysis: QueryAnalysis, rewriting: ISummaryRewriting): string {
  const index = analysis.indexOf(operation);
  const graph = `?${graphVariable(index)}`;
  const triple = [
    rewriting.term(operation.subject, 'subject', index),
    rewriting.term(operation.predicate, 'predicate', index),
    rewriting.term(operation.object, 'object', index),
  ].join(' ');
  const graphs = rewriting.graphs?.(index);
  const restrictions: [string, string[]][] = [
    ...graphs === undefined ? [] : <[string, string[]][]> [[ graphVariable(index), graphs.map(iri => `<${iri}>`) ]],
    ...rewriting.restrictions?.(index) ?? [],
  ];
  const filters = restrictions.map(([ variable, terms ]) => terms.length === 0 ?
    'FILTER(false)' :
    `FILTER(?${variable} IN (${terms.join(', ')}))`);
  return `{ ${[ `GRAPH ${graph} { ${triple} }`, ...filters ].join(' ')} }`;
}

/** A variable of the query in the summary query; blank nodes of the query are variables. */
export function variableName(term: RDF.Variable | RDF.BlankNode): string {
  return term.termType === 'Variable' ? term.value : `__b${term.value.replaceAll(/[^A-Za-z0-9_]/gu, '_')}`;
}

/** An RDF term in SPARQL syntax. */
export function sparqlTerm(term: RDF.Term): string {
  switch (term.termType) {
    case 'NamedNode':
      return `<${term.value}>`;
    case 'Literal':
      return literal(term);
    case 'Variable':
    case 'BlankNode':
      return `?${variableName(term)}`;
    default:
      throw new Error(`unsupported term ${term.termType}`);
  }
}

const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';

export function literal(term: RDF.Literal): string {
  const lexical = `"${term.value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')}"`;
  if (term.language) {
    return `${lexical}@${term.language}`;
  }
  if (term.datatype.value === XSD_STRING || term.datatype.value === RDF_LANG_STRING) {
    return lexical;
  }
  return `${lexical}^^<${term.datatype.value}>`;
}
