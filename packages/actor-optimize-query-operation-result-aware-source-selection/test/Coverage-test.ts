import { join } from 'node:path';
import { Algebra, AlgebraFactory } from '@comunica/utils-algebra';
import { getOperationSource } from '@comunica/utils-query-operation';
import type { Range } from '../lib/ConditionChecker';
import { ConditionChecker, expressionVariables } from '../lib/ConditionChecker';
import { LcgSummary } from '../lib/LcgSummary';
import { PlanBuilder } from '../lib/PlanBuilder';
import { QueryAnalysis } from '../lib/QueryAnalysis';
import { SassStrategy } from '../lib/SassStrategy';
import { literal, sparqlTerm, summaryQuery } from '../lib/SummaryQuery';
import { expressionString, MAX_REMOVED, PruningTrace, RemovalLog } from '../lib/Trace';
import { analyzed, CONTEXT, DF, parse, PREFIXES, source } from './helpers';

const AF = new AlgebraFactory(DF);
const SOURCES = [ source('http://e0/'), source('http://e1/') ];
function pattern(object: string): Algebra.Pattern {
  return AF.createPattern(DF.variable('x'), DF.namedNode('http://p/'), DF.variable(object));
}
const EXISTS = AF.createExistenceExpression(false, AF.createBgp([ pattern('e') ]));

/** The sources of the patterns of a plan, by object variable, in depth-first order. */
function sources(operation: Algebra.Operation): string[] {
  if (operation.type === Algebra.Types.PATTERN) {
    const pattern_ = <Algebra.Pattern> operation;
    return [ `${pattern_.object.value}@${String(getOperationSource(pattern_)!.source.referenceValue)}` ];
  }
  if (operation.type === Algebra.Types.BGP) {
    return (<Algebra.Bgp> operation).patterns.flatMap(sources);
  }
  const inputs = (<{ input?: Algebra.Operation | Algebra.Operation[] }> operation).input;
  return (Array.isArray(inputs) ? inputs : inputs === undefined ? [] : [ inputs ]).flatMap(sources);
}

describe('QueryAnalysis', () => {
  it('analyzes a lone pattern, and rejects an expression unknown to it', () => {
    const lone = pattern('a');
    const analysis = analyzed(lone);
    expect(analysis.patterns).toEqual([ lone ]);
    expect(() => analysis.indexOf(pattern('b'))).toThrow('unknown pattern');
  });

  it('finds the key patterns of patterns, joins, unions, values and other operations', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE {
      { ?x foaf:name ?a } { { ?x foaf:age ?b } UNION { ?x foaf:knows ?c } } VALUES ?x { ex:u }
      OPTIONAL { ?x ex:hobby ?d } BIND(1 AS ?e) }`);
    const analysis = analyzed(operation);
    expect(analysis.keyPatterns(operation)).toEqual([ 0, 1, 2 ]);
    expect(analysis.keyPatterns(analysis.patterns[3])).toEqual([ 3 ]);
    expect(analysis.keyPatterns(AF.createValues([], []))).toEqual([]);
  });

  it('accepts DISTINCT and REDUCED', () => {
    expect(QueryAnalysis.analyze(parse(`${PREFIXES} SELECT DISTINCT * WHERE { ?x foaf:age ?a }`))).toBeResult();
    expect(QueryAnalysis.analyze(parse(`${PREFIXES} SELECT REDUCED * WHERE { ?x foaf:age ?a }`))).toBeResult();
  });

  it('rejects EXISTS inside an aggregate expression', () => {
    const aggregate = AF.createAggregateExpression('count', EXISTS, false);
    const filter = AF.createFilter(AF.createBgp([ pattern('a') ]), aggregate);
    expect(QueryAnalysis.analyze(filter)).toBeError('EXISTS');
  });
});

describe('summaryQuery and terms', () => {
  it('writes a lone pattern and drops VALUES', () => {
    const lone = pattern('a');
    const term = { term: sparqlTerm };
    expect(summaryQuery(lone, analyzed(lone), term))
      .toBe('SELECT DISTINCT ?__g0 WHERE { SELECT DISTINCT ?__g0 WHERE { GRAPH ?__g0 { ?x <http://p/> ?a } } }');
    const operation = AF.createJoin([ AF.createBgp([ lone ]), AF.createValues([ DF.variable('x') ], []) ]);
    expect(summaryQuery(operation, analyzed(operation), term))
      .toBe('SELECT DISTINCT ?__g0 WHERE { { { SELECT DISTINCT ?__g0 WHERE { GRAPH ?__g0 { ?x <http://p/> ?a } } } } { } }');
    // Every variable selected: the pattern is kept as it is.
    expect(summaryQuery(lone, analyzed(lone), term, [ 'x', 'a' ]))
      .toBe('SELECT DISTINCT ?__g0 ?x ?a WHERE { GRAPH ?__g0 { ?x <http://p/> ?a } }');
  });

  it('projects away a variable repeated in its only pattern, but not a ? inside an IRI or another pattern', () => {
    const self = AF.createPattern(DF.variable('x'), DF.namedNode('http://p/?q=1'), DF.variable('x'));
    expect(summaryQuery(self, analyzed(self), { term: sparqlTerm }))
      .toBe('SELECT DISTINCT ?__g0 WHERE { SELECT DISTINCT ?__g0 WHERE { GRAPH ?__g0 { ?x <http://p/?q=1> ?x } } }');
    const joined = AF.createBgp([ self, pattern('a') ]);
    expect(summaryQuery(joined, analyzed(joined), { term: sparqlTerm })).toBe('SELECT DISTINCT ?__g0 ?__g1 WHERE { ' +
      '{ GRAPH ?__g0 { ?x <http://p/?q=1> ?x } } ' +
      '{ SELECT DISTINCT ?__g1 ?x WHERE { GRAPH ?__g1 { ?x <http://p/> ?a } } } }');
  });

  it('writes literals with escapes and language tags, and rejects quoted triples', () => {
    expect(literal(DF.literal('a"b\\c\nd\re', 'en'))).toBe('"a\\"b\\\\c\\nd\\re"@en');
    expect(sparqlTerm(DF.literal('x'))).toBe('"x"');
    expect(sparqlTerm(DF.blankNode('b-1'))).toBe('?__bb_1');
    const quad = DF.quad(DF.namedNode('s'), DF.namedNode('p'), DF.namedNode('o'));
    expect(() => sparqlTerm(quad)).toThrow('unsupported term Quad');
  });
});

describe('PlanBuilder', () => {
  it('plans a lone pattern, a join of groups and VALUES', () => {
    const lone = pattern('a');
    expect(sources(new PlanBuilder(AF, analyzed(lone), SOURCES).build(lone, [[ 1 ], [ 0 ]]))).toEqual([ 'a@http://e0/', 'a@http://e1/' ]);
    const operation = parse(`${PREFIXES} SELECT * WHERE { { ?x foaf:name ?a } { ?x foaf:age ?b } VALUES ?x { ex:u } }`);
    const plan = new PlanBuilder(AF, analyzed(operation), SOURCES).build(operation, [[ 0, 1 ], [ 1, 1 ]]);
    expect(sources(plan)).toEqual([ 'a@http://e0/', 'b@http://e1/', 'a@http://e1/', 'b@http://e1/' ]);
  });
});

describe('LcgSummary', () => {
  it('builds from a shape index the same LCGs as the folder that shex-to-summary writes from it', async() => {
    const fromIndex = await LcgSummary.load(join(__dirname, 'fixtures', 'paper', 'index', 'shape-index.ttl'));
    const fromFolder = await LcgSummary.load(join(__dirname, 'fixtures', 'paper', 'lcg'));
    const [ index, folder ] = [ fromIndex, fromFolder ].map(loaded => (<{ value: LcgSummary }> loaded).value);
    expect(index.lcgs).toEqual(folder.lcgs);
    expect(index.refinements).toEqual(folder.refinements);
    expect(index.identifiers).toEqual(folder.identifiers);
    expect(index.regionShapes).toEqual(folder.regionShapes);
    expect(index.entities).toEqual(folder.entities);
    expect(index.blankShapes).toEqual(folder.blankShapes);
    expect([ index.coarse.size, index.refined.size ]).toEqual([ folder.coarse.size, folder.refined.size ]);
    expect(index.coarse.getQuads().map(quad => quad.object.value).sort())
      .toEqual(folder.coarse.getQuads().map(quad => quad.object.value).sort());
  });

  it('fails to load an invalid shape index', async() => {
    const path = join(__dirname, 'fixtures', 'broken', 'shape-index.ttl');
    await expect(LcgSummary.load(path)).resolves.toBeError(new Error(
      `cannot load the shape index ${path}: ${path}: an entry needs si:shape, si:subweb and si:schema`,
    ));
  });

  it('fails to load a coarse LCG without refined LCGs, which S2 would lose', async() => {
    const unrefined = join(__dirname, 'fixtures', 'broken', 'unrefined');
    await expect(LcgSummary.load(unrefined)).resolves
      .toBeError(new Error(`invalid summary ${unrefined}: the coarse LCG urn:lcg:c has no refined LCG`));
  });

  it('fails to load when a graph file of the LCGs is missing', async() => {
    const noCoarse = join(__dirname, 'fixtures', 'broken', 'no-coarse');
    await expect(LcgSummary.load(noCoarse)).resolves.toBeError(new Error(`cannot load the summary ${noCoarse}/lcg-coarse.nq: ` +
      `ENOENT: no such file or directory, open '${noCoarse}/lcg-coarse.nq'`));
    const noRefined = join(__dirname, 'fixtures', 'broken', 'no-refined');
    await expect(LcgSummary.load(noRefined)).resolves.toBeError(new Error(`cannot load the summary ${noRefined}/lcg-refined.nq: ` +
      `ENOENT: no such file or directory, open '${noRefined}/lcg-refined.nq'`));
  });
});

describe('ConditionChecker details', () => {
  it('tests the kind of a blank node term', async() => {
    const loaded = await LcgSummary.load(join(__dirname, 'fixtures', 'checker'));
    const checker = new ConditionChecker((<{ value: LcgSummary }> loaded).value);
    const isBlank = AF.createOperatorExpression('isblank', [ AF.createTermExpression(DF.variable('a')) ]);
    expect(checker.filter(isBlank, new Map([[ 'a', [{ kind: 'term', term: DF.blankNode('b') }]]]))).toBe('true');
  });

  it('tests the kind of a term range, and contains with an allowed-value option', async() => {
    const loaded = await LcgSummary.load(join(__dirname, 'fixtures', 'checker'));
    const checker = new ConditionChecker((<{ value: LcgSummary }> loaded).value);
    const isLiteral = AF.createOperatorExpression('isliteral', [ AF.createTermExpression(DF.variable('a')) ]);
    expect(checker.filter(isLiteral, new Map([[ 'a', [{ kind: 'term', term: DF.literal('x') }]]]))).toBe('true');
    const allowed: Range = { kind: 'identifier', options: [{ kind: 'value', value: DF.literal('x') }]};
    expect(checker.mayContain(allowed, DF.literal('y'))).toBe(false);
  });

  it('has no variables in an EXISTS expression', () => {
    expect(expressionVariables(EXISTS)).toEqual([]);
  });
});

describe('expressionString', () => {
  it('writes operators, negations, functions and other expressions', () => {
    const a = AF.createTermExpression(DF.variable('a'));
    expect(expressionString(AF.createOperatorExpression('!', [ a ]))).toBe('!?a');
    expect(expressionString(AF.createOperatorExpression('in', [ a, AF.createTermExpression(DF.literal('1')) ])))
      .toBe('IN(?a, "1")');
    expect(expressionString(AF.createNamedExpression(DF.namedNode('http://f/'), [ a ]))).toBe('<http://f/>(?a)');
    expect(expressionString(EXISTS)).toBe('existence');
  });
});

describe('PruningTrace', () => {
  it('names a source without a URL by its index, and an unassigned pattern by null', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a OPTIONAL { ?x foaf:age ?b } }`);
    const nameless = <typeof SOURCES[0]> <unknown> { source: { referenceValue: {}}};
    const trace = new PruningTrace(analyzed(operation), [ SOURCES[0], nameless ]);
    trace.stage('s3', trace.pairs([[ 1, undefined ]]), new Set(), [{ assignment: [ 1, undefined ], cause: 'c' }], 's3');
    expect(trace.result().stages).toEqual([{
      stage: 's3',
      pairsIn: 1,
      pairsOut: 0,
      removedPairs: [ '0 1' ],
      causes: { c: 1 },
      removed: [{ assignment: [ '1', null ], cause: 'c' }],
      removedTotal: 1,
    }]);
  });

  it('records the same stage from a bounded RemovalLog as from every removal', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a . ?x foaf:age ?b }`);
    const removals = [
      ...Array.from({ length: MAX_REMOVED + 100 }, () => ({ assignment: [ 0, 0 ], cause: 'a' })),
      // New pairs after the first MAX_REMOVED removals: kept for their cause.
      { assignment: [ 1, 1 ], cause: 'b' },
      // Pairs already seen: only counted.
      { assignment: [ 0, 1 ], cause: 'c' },
    ];
    const full = new PruningTrace(analyzed(operation), SOURCES);
    const bounded = new PruningTrace(analyzed(operation), SOURCES);
    const log = new RemovalLog(bounded);
    for (const removal of removals) {
      log.add(removal);
    }
    expect(log.removals).toHaveLength(MAX_REMOVED + 1);
    expect(log.total).toBe(MAX_REMOVED + 102);
    full.stage('s', full.exhaustive(), new Set(), removals, 's');
    bounded.stage('s', bounded.exhaustive(), new Set(), log, 's');
    expect(bounded.result()).toEqual(full.result());
    expect(bounded.result().stages[0].causes).toEqual({ a: 2, b: 2 });
    expect(bounded.result().stages[0].removedTotal).toBe(MAX_REMOVED + 102);
  });
});

describe('SassStrategy filter scopes', () => {
  const FOLDER = join(__dirname, 'fixtures', 'paper', 'lcg');
  const PAPER = [ source('http://e1.example/sparql'), source('http://e2.example/sparql') ];

  async function assignments(operation: Algebra.Operation): Promise<unknown> {
    const selection = await new SassStrategy(FOLDER, { refine: true, conditions: true })
      .select(operation, analyzed(operation), PAPER, CONTEXT);
    return (<{ value: { assignments: unknown[] }}> selection).value.assignments;
  }

  it('selects for a lone pattern operation', async() => {
    const lone = AF.createPattern(DF.variable('x'), DF.namedNode('http://xmlns.com/foaf/0.1/age'), DF.variable('a'));
    await expect(assignments(lone)).resolves.toEqual([[ 0 ]]);
  });

  it('never refutes a filter on a variable bound by BIND, which no pattern binds', async() => {
    await expect(assignments(parse(`${PREFIXES} SELECT * WHERE { ?x foaf:age ?a BIND(500 AS ?b) FILTER(?b > 200) }`))).resolves
      .toEqual([[ 0 ]]);
  });

  it('refutes a filter inside one group of a join', async() => {
    await expect(assignments(parse(`${PREFIXES} SELECT * WHERE {
      { ?x foaf:age ?a FILTER(?a > 200) } { ?x a ex:User } }`))).resolves.toEqual([]);
  });
});
