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
  const occurrences = new Map<string, number>();
  for (const [ index, member ] of analysis.patterns.entries()) {
    for (const name of variablesOf(triple(member, index, rewriting))) {
      occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
    }
  }
  const context: IContext = { analysis, rewriting, occurrences, projected: new Set(variables) };
  return `SELECT DISTINCT ${variables.map(variable => `?${variable}`).join(' ')} WHERE ${group(operation, context)}`;
}

/** What the rendering of the summary query reads. */
interface IContext {
  analysis: QueryAnalysis;
  rewriting: ISummaryRewriting;
  /** The number of patterns in which each variable of the summary query occurs. */
  occurrences: Map<string, number>;
  /** The variables the summary query selects. */
  projected: Set<string>;
}

function group(operation: Algebra.Operation, context: IContext): string {
  switch (operation.type) {
    case Algebra.Types.PATTERN:
      return pattern(<Algebra.Pattern> operation, context);
    case Algebra.Types.BGP:
      return `{ ${(<Algebra.Bgp> operation).patterns.map(member => pattern(member, context)).join(' ')} }`;
    case Algebra.Types.JOIN:
      return `{ ${(<Algebra.Join> operation).input.map(input => group(input, context)).join(' ')} }`;
    case Algebra.Types.UNION:
      return `{ ${(<Algebra.Union> operation).input.map(input => group(input, context)).join(' UNION ')} }`;
    case Algebra.Types.LEFT_JOIN: {
      const [ left, right ] = (<Algebra.LeftJoin> operation).input;
      return `{ ${group(left, context)} OPTIONAL ${group(right, context)} }`;
    }
    case Algebra.Types.VALUES:
      return '{ }';
    default:
      return group((<Algebra.Single> operation).input, context);
  }
}

/** The terms of a pattern of the query, rewritten, in SPARQL syntax. */
function triple(operation: Algebra.Pattern, index: number, rewriting: ISummaryRewriting): string[] {
  return [
    rewriting.term(operation.subject, 'subject', index),
    rewriting.term(operation.predicate, 'predicate', index),
    rewriting.term(operation.object, 'object', index),
  ];
}

/** The variables among some terms in SPARQL syntax, once each, in order. */
function variablesOf(terms: string[]): string[] {
  return [ ...new Set(terms.filter(term => term.startsWith('?')).map(term => term.slice(1))) ];
}

/**
 * A pattern `GRAPH ?g_i { tp_i' }` with its restrictions. A variable that occurs in this pattern only and is not
 * selected joins with nothing, so it is projected away inside the pattern (`SELECT DISTINCT` over its other
 * variables): the solutions of the summary query are the same, but its evaluation no longer multiplies the
 * matches of the pattern by the many terms of the summary such a variable can take.
 *
 * The graphs are restricted by `VALUES ?g_i`, which `?g_i`, always bound by the pattern, joins with: the same
 * solutions as `FILTER(?g_i IN (…))`, but each graph is looked up instead of every match of the pattern being
 * tested (9.7 s down to 0.1 s for a second stage over FedShop's 200 sources). The other restrictions stay filters,
 * which Comunica evaluates faster on some queries and slower on others.
 */
function pattern(operation: Algebra.Pattern, context: IContext): string {
  const { analysis, rewriting, occurrences, projected } = context;
  const index = analysis.indexOf(operation);
  const graph = `?${graphVariable(index)}`;
  const rendered = triple(operation, index, rewriting);
  const graphs = rewriting.graphs?.(index);
  const values = graphs === undefined ? [] : [ `VALUES ${graph} { ${graphs.map(iri => `<${iri}>`).join(' ')} }` ];
  const filters = (rewriting.restrictions?.(index) ?? []).map(([ variable, terms ]) => terms.length === 0 ?
    'FILTER(false)' :
    `FILTER(?${variable} IN (${terms.join(', ')}))`);
  const body = [ ...values, `GRAPH ${graph} { ${rendered.join(' ')} }`, ...filters ].join(' ');
  const variables = [ graphVariable(index), ...variablesOf(rendered) ];
  const kept = variables.filter(name => projected.has(name) || occurrences.get(name) !== 1 ||
    name === graphVariable(index));
  if (kept.length === variables.length) {
    return `{ ${body} }`;
  }
  return `{ SELECT DISTINCT ${kept.map(name => `?${name}`).join(' ')} WHERE { ${body} } }`;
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
