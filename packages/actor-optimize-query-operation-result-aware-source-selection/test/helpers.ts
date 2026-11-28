import { ActionContext } from '@comunica/core';
import type { IQuerySourceWrapper } from '@comunica/types';
import type { Algebra } from '@comunica/utils-algebra';
import { toAlgebra } from '@traqula/algebra-sparql-1-2';
import { Parser } from '@traqula/parser-sparql-1-2';
import { AstFactory } from '@traqula/rules-sparql-1-2';
import { DataFactory } from 'rdf-data-factory';
import { isError } from 'result-interface';
import { QueryAnalysis } from '../lib/QueryAnalysis';

// The matchers toBeResult and toBeError of result-interface, registered for every test that imports the helpers; the
// package only exposes them under this subpath.
// eslint-disable-next-line no-restricted-imports
import 'result-interface/jest';

export const DF = new DataFactory();
export const CONTEXT = new ActionContext();

/** Parses a query into the algebra, as the SPARQL parse actor of Comunica does. */
export function parse(query: string): Algebra.Operation {
  const astFactory = new AstFactory();
  const syntax = new Parser().parse(query, { astFactory });
  return <Algebra.Operation> toAlgebra(syntax, { quads: true, blankToVariable: true, dataFactory: DF });
}

/** A source with a SPARQL endpoint URL. */
export function source(url: string): IQuerySourceWrapper {
  return <IQuerySourceWrapper> <unknown> { source: { referenceValue: url }};
}

export const PREFIXES = `
PREFIX ex: <http://example.org/>
PREFIX foaf: <http://xmlns.com/foaf/0.1/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
`;

/** The analysis of a query that the source selection handles. */
export function analyzed(operation: Algebra.Operation): QueryAnalysis {
  const analysis = QueryAnalysis.analyze(operation);
  if (isError(analysis)) {
    throw new Error(analysis.error);
  }
  return analysis.value;
}

// The matchers of result-interface/jest are typed on `@jest/expect`, while this repository types `expect` with the
// globals of @types/jest: declare them there too.
declare global {
  // eslint-disable-next-line ts/no-namespace
  namespace jest {
    interface Matchers<R> {
      /** Asserts a successful Result; with an argument, also deep-equals its value. */
      toBeResult: (expected?: unknown) => R;
      /** Asserts a failed Result; with an argument, also deep-equals its error. */
      toBeError: (expected?: unknown) => R;
    }
  }
}
