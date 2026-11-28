import { join } from 'node:path';
import { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import { isError } from 'result-interface';
import type { Range } from '../lib/ConditionChecker';
import { ConditionChecker } from '../lib/ConditionChecker';
import { LcgSummary } from '../lib/LcgSummary';
import { DF, parse } from './helpers';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const iri = (value: string): RDF.NamedNode => DF.namedNode(value);
const typed = (value: string, datatype: string): RDF.Literal => DF.literal(value, DF.namedNode(`${XSD}${datatype}`));

const loaded = LcgSummary.load(join(__dirname, 'fixtures', 'checker'));
let checker: ConditionChecker;

/** The range of an identifier, region or shape of the fixture, by its IRI. */
function range(value: string): Range {
  return checker.range(iri(value));
}

/** The expression of `FILTER(<text>)`. */
function expression(text: string): Algebra.Expression {
  let found: Algebra.Expression | undefined;
  const visit = (operation: Algebra.Operation): void => {
    if (operation.type === Algebra.Types.FILTER) {
      found = (<Algebra.Filter> operation).expression;
      return;
    }
    const input = (<{ input?: Algebra.Operation }> operation).input;
    if (input !== undefined) {
      visit(input);
    }
  };
  visit(parse(`PREFIX xsd: <${XSD}> SELECT * WHERE { ?s ?p ?o FILTER(${text}) }`));
  return found!;
}

function filter(text: string, ranges: Record<string, string[]>): string {
  return checker.filter(expression(text), new Map(Object.entries(ranges).map(([ variable, iris ]) =>
    [ variable, iris.map(value => value.startsWith('"') ?
      <Range> { kind: 'term', term: parseLiteral(value) } :
      range(value)) ])));
}

/** `"lexical"^^xsd:type` or `"lexical"`. */
function parseLiteral(text: string): RDF.Literal {
  const match = /^"(.*)"(?:\^\^xsd:(\w+))?$/u.exec(text)!;
  return match[2] === undefined ? DF.literal(match[1]) : typed(match[1], match[2]);
}

describe('ConditionChecker', () => {
  beforeAll(async() => {
    const summary = await loaded;
    if (isError(summary)) {
      throw summary.error;
    }
    checker = new ConditionChecker(summary.value);
  });

  describe('ConditionChecker.range', () => {
    it('maps regions, identifiers and blank-node shapes, and keeps other terms', () => {
      expect(range('urn:region:user')).toEqual({ kind: 'region', region: 'urn:region:user' });
      expect(range('urn:id:str')).toEqual({ kind: 'identifier', options: [
        { kind: 'constraint', constraint: { type: 'NodeConstraint', datatype: `${XSD}string` }},
      ]});
      expect(range('http://ex/Blank')).toEqual({ kind: 'blank', shape: 'http://ex/Blank' });
      expect(range('http://other/')).toEqual({ kind: 'term', term: iri('http://other/') });
      expect(checker.range(DF.literal('a'))).toEqual({ kind: 'term', term: DF.literal('a') });
    });
  });

  describe('ConditionChecker.mayContain', () => {
    it.each(<[string, RDF.Term, boolean][]> [
      [ 'urn:region:user', iri('http://e1.example/user/u1'), true ],
      // The admin is selected by both shapes, so it is in the shared region only.
      [ 'urn:region:user', iri('http://e1.example/user/admin'), false ],
      [ 'urn:region:admin', iri('http://e1.example/user/admin'), true ],
      [ 'urn:region:user', DF.literal('http://e1.example/user/u1'), false ],
      [ 'http://ex/Blank', DF.blankNode('b'), true ],
      [ 'http://ex/Blank', iri('http://e1.example/user/u1'), false ],
      [ 'urn:id:int', typed('5', 'int'), true ],
      [ 'urn:id:int', typed('0', 'integer'), true ],
      [ 'urn:id:int', typed('10', 'integer'), false ],
      [ 'urn:id:int', typed('-1', 'integer'), false ],
      [ 'urn:id:int', DF.literal('5'), false ],
      [ 'urn:id:int', iri('http://x/'), false ],
      [ 'urn:id:dec', typed('5', 'decimal'), false ],
      [ 'urn:id:dec', typed('20', 'double'), true ],
      [ 'urn:id:values', iri('http://v.org/a'), true ],
      [ 'urn:id:values', iri('http://v.org/b'), false ],
      [ 'urn:id:values', DF.literal('x'), true ],
      [ 'urn:id:values', DF.literal('y'), false ],
      // "1" and "true" are the same xsd:boolean value.
      [ 'urn:id:values', typed('true', 'boolean'), true ],
      [ 'urn:id:values', DF.literal('chat', 'fr'), true ],
      [ 'urn:id:values', DF.literal('chat', 'en'), false ],
      [ 'urn:id:stem', iri('http://s.org/k'), true ],
      [ 'urn:id:stem', iri('http://t.org/k'), false ],
      [ 'urn:id:litstem', DF.literal('zz'), true ],
      [ 'urn:id:litstem', iri('http://s.org/k'), false ],
      [ 'urn:id:ref', iri('http://anything/'), true ],
      [ 'urn:id:date', typed('2020-01-01Z', 'date'), true ],
      [ 'urn:id:date', typed('2020-01-01', 'dateTime'), false ],
    ])('%s may contain %o: %s', (value, term, expected) => {
      expect(checker.mayContain(range(value), term)).toBe(expected);
    });

    it('compares allowed values by value for numbers, by datatype for other literals, and exactly for strings', () => {
      const term = (value: RDF.Term): Range => ({ kind: 'term', term: value });
      expect(checker.mayContain(term(typed('1', 'int')), typed('01', 'integer'))).toBe(true);
      expect(checker.mayContain(term(typed('1', 'int')), typed('2', 'integer'))).toBe(false);
      const midnight = term(typed('2020-01-01T00:00:00Z', 'dateTime'));
      expect(checker.mayContain(midnight, typed('2020-01-01T01:00:00+01:00', 'dateTime'))).toBe(true);
      expect(checker.mayContain(term(DF.literal('a', 'EN')), DF.literal('a', 'en'))).toBe(true);
      expect(checker.mayContain(term(DF.literal('a')), DF.literal('b'))).toBe(false);
      expect(checker.mayContain(term(DF.blankNode('a')), DF.blankNode('b'))).toBe(true);
      expect(checker.mayContain(term(iri('http://a/')), DF.literal('http://a/'))).toBe(false);
      expect(checker.mayContain(term(iri('http://a/')), iri('http://a/'))).toBe(true);
      expect(checker.mayContain(term(iri('http://a/')), iri('http://b/'))).toBe(false);
    });
  });

  describe('ConditionChecker.mayIntersect', () => {
    it.each([
      [ 'urn:id:int', 'urn:id:dec', true ],
      [ 'urn:id:int', 'urn:id:big', false ],
      [ 'urn:id:upto5', 'urn:id:from5', true ],
      [ 'urn:id:upto5', 'urn:id:dec', false ],
      [ 'urn:id:str', 'urn:id:int', false ],
      [ 'urn:id:str', 'urn:id:lit', true ],
      [ 'urn:id:iri', 'urn:id:lit', false ],
      [ 'urn:id:lit', 'urn:id:date', true ],
      [ 'urn:id:ref', 'urn:id:str', true ],
      [ 'urn:id:user', 'urn:id:iri', true ],
      [ 'urn:id:str', 'urn:id:user', false ],
      [ 'urn:region:user', 'urn:region:user', true ],
      [ 'urn:region:user', 'urn:region:admin', false ],
      [ 'http://ex/Blank', 'http://ex/Blank', true ],
      [ 'urn:region:user', 'http://ex/Blank', false ],
      [ 'urn:id:iri', 'urn:region:user', true ],
      [ 'urn:region:user', 'urn:id:str', false ],
      [ 'urn:id:stem', 'urn:region:user', true ],
      [ 'urn:id:values', 'urn:region:user', false ],
      [ 'urn:id:user', 'urn:region:user', true ],
      [ 'urn:id:ref', 'urn:region:user', true ],
      [ 'urn:id:bnode', 'http://ex/Blank', true ],
      [ 'urn:id:iri', 'http://ex/Blank', false ],
      [ 'http://e1.example/user/u1', 'urn:region:user', true ],
      [ 'urn:region:admin', 'http://e1.example/user/u1', false ],
    ])('%s and %s may intersect: %s', (left, right, expected) => {
      expect(checker.mayIntersect(range(left), range(right))).toBe(expected);
    });

    it('intersects an identifier allowing a single IRI of a region with that region only', () => {
      const value: Range = { kind: 'identifier', options: [{ kind: 'constraint', constraint: {
        type: 'NodeConstraint',
        values: [ 'http://e1.example/user/admin' ],
      }}]};
      expect(checker.mayIntersect(value, range('urn:region:admin'))).toBe(true);
      expect(checker.mayIntersect(value, range('urn:region:user'))).toBe(false);
    });
  });

  describe('ConditionChecker.filter', () => {
    it('does not decide a filter with a variable without range', () => {
      expect(filter('?a > 200', {})).toBe('unknown');
    });

    it.each([
      [ '?a > 200', 'false' ],
      [ '?a < 0', 'false' ],
      [ '?a <= 0', 'unknown' ],
      [ '?a >= 10', 'false' ],
      [ '?a > 9', 'unknown' ],
      [ '200 < ?a', 'false' ],
      [ '0 >= ?a', 'unknown' ],
      [ '?a > ?b', 'unknown' ],
      [ '?a > "x"', 'unknown' ],
      [ '?a > 200 && ?a < 5', 'false' ],
      [ '?a > 200 || ?a < 0', 'false' ],
      [ '?a > 200 || isLiteral(?a)', 'true' ],
      [ '?a > 200 || ?a > 5', 'unknown' ],
      [ 'isLiteral(?a) && isLiteral(?a)', 'true' ],
      [ 'isIRI(?a) && ?a > 2', 'false' ],
      [ '?a > 2 && isLiteral(?a)', 'unknown' ],
      [ '!isLiteral(?a)', 'false' ],
      [ '!isIRI(?a)', 'unknown' ],
      [ 'BOUND(?a)', 'true' ],
      [ 'isURI(?a)', 'false' ],
      [ 'isBlank(?a)', 'false' ],
      [ 'isIRI(<http://x/>) && isLiteral(?a)', 'unknown' ],
      [ '?a = "abc"', 'false' ],
      [ 'sameTerm(?a, 5)', 'unknown' ],
      [ '?a = ?b', 'unknown' ],
      [ '?a IN (100, 200)', 'false' ],
      [ '?a IN (100, 5)', 'unknown' ],
      [ 'CONTAINS(STR(?a), "1")', 'unknown' ],
      [ '?a', 'unknown' ],
      [ '<http://f/>(?a)', 'unknown' ],
    ])('decides %s on [0, 10) as %s', (text, expected) => {
      expect(filter(text, { a: [ 'urn:id:int' ], b: [ 'urn:id:int' ]})).toBe(expected);
    });

    it.each([
      [ '?d <= 5', 'urn:id:dec', 'false' ],
      [ '?d > 20', 'urn:id:dec', 'false' ],
      [ '?d >= 20', 'urn:id:dec', 'unknown' ],
      [ '?d > 5', 'urn:region:user', 'false' ],
      [ '?d > 5', 'http://ex/Blank', 'false' ],
      [ '?d > 5', '"3"^^xsd:int', 'false' ],
      [ '?d > 5', '"7"^^xsd:int', 'unknown' ],
      [ '?d > 5', '"x"', 'false' ],
      [ '?d > 5', '"x"^^xsd:dateTime', 'unknown' ],
      [ '?d > 5', '"x"^^xsd:int', 'unknown' ],
      [ '?d > 5', 'urn:id:lit', 'unknown' ],
      [ '?d > 5', 'urn:id:str', 'false' ],
      [ '?d > 5', 'urn:id:iri', 'false' ],
      [ '?d > 5', 'urn:id:ref', 'unknown' ],
      [ '?d > 8', 'urn:id:ref', 'false' ],
      [ 'isBlank(?d)', 'http://ex/Blank', 'true' ],
      [ 'isIRI(?d)', 'urn:region:user', 'true' ],
      [ 'isIRI(?d)', 'urn:id:nonlit', 'unknown' ],
      [ 'isLiteral(?d)', 'urn:id:nonlit', 'false' ],
      [ 'isLiteral(?d)', 'urn:id:values', 'unknown' ],
      [ 'isLiteral(?d)', 'urn:id:ref', 'unknown' ],
      [ 'isIRI(?d)', 'urn:id:user', 'true' ],
      [ '?d = <http://e1.example/user/admin>', 'urn:region:user', 'false' ],
      [ '<http://e1.example/user/u1> = ?d', 'urn:region:user', 'unknown' ],
      [ 'STRSTARTS(STR(?d), "http://e2")', 'urn:region:user', 'false' ],
      [ 'STRSTARTS(STR(?d), "http://e1.example/u")', 'urn:region:user', 'unknown' ],
      [ 'STRSTARTS(STR(?d), "http://e1.example/user/a")', 'urn:region:admin', 'unknown' ],
      [ 'STRSTARTS(STR(?d), "http://e1.example/user/b")', 'urn:region:admin', 'false' ],
      [ 'STRSTARTS(STR(?d), "http://e1")', 'http://e1.example/user/u1', 'true' ],
      [ 'STRSTARTS(STR(?d), "http://e2")', 'http://e1.example/user/u1', 'false' ],
      [ 'STRSTARTS(STR(?d), "http://e2")', 'http://ex/Blank', 'false' ],
      [ 'STRSTARTS(STR(?d), "http://e2")', 'urn:id:iri', 'unknown' ],
      [ 'STRSTARTS(?d, "http://e2")', 'urn:region:user', 'unknown' ],
      [ 'STRSTARTS(STR(?d), ?d)', 'urn:region:user', 'unknown' ],
      [ 'REGEX(STR(?d), "^http://e2")', 'urn:region:user', 'false' ],
      [ 'REGEX(STR(?d), "^http://e1.ex")', 'urn:region:user', 'unknown' ],
      [ 'REGEX(STR(?d), "^http://e2", "i")', 'urn:region:user', 'unknown' ],
    ])('decides %s on %s as %s', (text, value, expected) => {
      expect(filter(text, { d: [ value ]})).toBe(expected);
    });

    it('is false when the filter is false on one of the ranges of a variable, and true only when true on all', () => {
      expect(filter('?a > 200', { a: [ 'urn:id:lit', 'urn:id:int' ]})).toBe('false');
      expect(filter('isLiteral(?a)', { a: [ 'urn:id:int', 'urn:id:str' ]})).toBe('true');
      expect(filter('isLiteral(?a)', { a: [ 'urn:id:int', 'urn:id:lit', 'urn:id:nonlit' ]})).toBe('false');
    });
  });
});
