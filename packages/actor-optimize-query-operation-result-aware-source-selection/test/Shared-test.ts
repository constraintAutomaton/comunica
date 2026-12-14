import { Algebra, AlgebraFactory } from '@comunica/utils-algebra';
import { getOperationSource } from '@comunica/utils-query-operation';
import { DO_NOT_CARE, summarizeIri } from 'shex_to_summary';
import { summarizedTerm } from '../lib/FedUpStrategy';
import { PlanBuilder } from '../lib/PlanBuilder';
import { QueryAnalysis } from '../lib/QueryAnalysis';
import { askable } from '../lib/QueryTimeAsk';
import { sparqlTerm, summaryQuery } from '../lib/SummaryQuery';
import { analyzed, DF, parse, PREFIXES, source } from './helpers';

const AF = new AlgebraFactory(DF);
const SOURCES = [ source('http://e0/'), source('http://e1/'), source('http://e2/') ];

/** A plan with every pattern written as `<object local name>@<source>`, to compare plans exactly. */
function describe_(operation: Algebra.Operation): unknown {
  switch (operation.type) {
    case Algebra.Types.PATTERN: {
      const pattern = <Algebra.Pattern> operation;
      return `${pattern.object.value}@${String(getOperationSource(pattern)!.source.referenceValue)}`;
    }
    case Algebra.Types.JOIN:
    case Algebra.Types.UNION:
      return { [operation.type]: (<Algebra.Multi> operation).input.map(describe_) };
    case Algebra.Types.LEFT_JOIN:
      return { leftjoin: (<Algebra.LeftJoin> operation).input.map(describe_) };
    case Algebra.Types.VALUES:
      return 'empty';
    default:
      return describe_((<Algebra.Single> operation).input);
  }
}

const OPTIONAL_EXISTS = 'SELECT * WHERE { ?x ?p ?o OPTIONAL { ?x ?q ?y FILTER EXISTS { ?y ?r ?z } } }';
const FUNCTION_EXISTS = 'SELECT * WHERE { ?x ?p ?o FILTER(BOUND(?o) && NOT EXISTS { ?x ?q ?y }) }';

describe('QueryAnalysis', () => {
  it('indexes the patterns depth first and marks the optional ones', () => {
    const analysis = analyzed(parse(`${PREFIXES} SELECT * WHERE {
      ?x foaf:name ?a . { ?x foaf:age ?b } UNION { ?x foaf:knows ?c } OPTIONAL { ?x ex:hobby ?d } }`));
    expect(analysis.patterns.map(pattern => pattern.object.value)).toEqual([ 'a', 'b', 'c', 'd' ]);
    expect(analysis.mandatory).toEqual([ true, true, true, false ]);
  });

  it.each([
    [ 'SERVICE', 'SELECT * WHERE { SERVICE <http://s/> { ?x ?p ?o } }', 'unsupported operation service' ],
    [ 'a nested projection', 'SELECT * WHERE { ?x ?p ?o { SELECT ?x WHERE { ?x ?q ?y } } }', 'nested project' ],
    [ 'EXISTS', 'SELECT * WHERE { ?x ?p ?o FILTER EXISTS { ?x ?q ?y } }', 'EXISTS' ],
    [ 'EXISTS in a BIND', 'SELECT * WHERE { ?x ?p ?o BIND(EXISTS { ?x ?q ?y } AS ?e) }', 'EXISTS' ],
    [ 'EXISTS in an ORDER BY', 'SELECT * WHERE { ?x ?p ?o } ORDER BY (EXISTS { ?x ?q ?y })', 'EXISTS' ],
    [ 'EXISTS in an OPTIONAL condition', OPTIONAL_EXISTS, 'EXISTS' ],
    [ 'NOT EXISTS under a function', FUNCTION_EXISTS, 'EXISTS' ],
    [ 'a property path', 'SELECT * WHERE { ?x foaf:knows+ ?o }', 'unsupported operation path' ],
    [ 'MINUS', 'SELECT * WHERE { ?x ?p ?o MINUS { ?x ?q ?y } }', 'unsupported operation minus' ],
    [ 'GRAPH', 'SELECT * WHERE { GRAPH ?g { ?x ?p ?o } }', 'named graph' ],
    [ 'a quoted triple', 'SELECT * WHERE { << ?x ?p ?o >> ?q ?y }', 'quoted triple' ],
  ])('rejects %s, with the reason', (_, query, reason) => {
    expect(QueryAnalysis.analyze(parse(`${PREFIXES} ${query}`))).toBeError(reason);
  });

  it('accepts the handled operations and aggregates over them', () => {
    const analysis = QueryAnalysis.analyze(parse(`${PREFIXES} SELECT ?x (COUNT(?o) AS ?n) WHERE {
      ?x ?p ?o BIND(STR(?o) AS ?s) VALUES ?x { ex:a } FILTER(?s != "") } GROUP BY ?x ORDER BY ?x LIMIT 1`));
    expect(analysis).toBeResult();
    expect((<{ value: QueryAnalysis }> analysis).value.patterns.map(pattern => pattern.object.value)).toEqual([ 'o' ]);
  });
});

describe('summaryQuery', () => {
  it(`puts every pattern in its graph, keeps UNION and OPTIONAL, drops filters, restricts graphs, and projects
    away inside its pattern a variable occurring in no other pattern and not selected`, () => {
    const operation = parse(`${PREFIXES} SELECT ?x WHERE {
      ?x foaf:name "a" . { ?x foaf:age ?b } UNION { ?x foaf:knows ?c } OPTIONAL { ?x ex:hobby ?d } FILTER(?b > 1) }`);
    const analysis = analyzed(operation);
    const query = summaryQuery(operation, analysis, {
      term: term => sparqlTerm(term),
      graphs: pattern => pattern === 0 ? [ 'http://e1/' ] : undefined,
      restrictions: pattern => pattern === 1 ? [[ 'b', []]] : [],
    }, [ 'b' ]);
    expect(query).toBe('SELECT DISTINCT ?__g0 ?__g1 ?__g2 ?__g3 ?b WHERE { { { ' +
      '{ VALUES ?__g0 { <http://e1/> } GRAPH ?__g0 { ?x <http://xmlns.com/foaf/0.1/name> "a" } } } ' +
      '{ { { GRAPH ?__g1 { ?x <http://xmlns.com/foaf/0.1/age> ?b } FILTER(false) } } UNION ' +
      '{ { SELECT DISTINCT ?__g2 ?x WHERE { GRAPH ?__g2 { ?x <http://xmlns.com/foaf/0.1/knows> ?c } } } } } } ' +
      'OPTIONAL { { SELECT DISTINCT ?__g3 ?x WHERE { GRAPH ?__g3 { ?x <http://example.org/hobby> ?d } } } } }');
  });

  it('restricts a pattern to no graph with an empty VALUES, before its other restrictions', () => {
    const operation = parse(`${PREFIXES} SELECT ?b WHERE { ?x foaf:age ?b }`);
    const query = summaryQuery(operation, analyzed(operation), {
      term: term => sparqlTerm(term),
      graphs: () => [],
      restrictions: () => [[ 'b', [ '1', '2' ]]],
    }, [ 'b' ]);
    expect(query).toBe('SELECT DISTINCT ?__g0 ?b WHERE { { SELECT DISTINCT ?__g0 ?b WHERE { VALUES ?__g0 {  } ' +
      'GRAPH ?__g0 { ?x <http://xmlns.com/foaf/0.1/age> ?b } FILTER(?b IN (1, 2)) } } }');
  });
});

describe('PlanBuilder', () => {
  it('builds the union over the distinct assignments of a BGP of the join of its patterns', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a . ?x foaf:age ?b }`);
    const analysis = analyzed(operation);
    const plan = new PlanBuilder(AF, analysis, SOURCES).build(operation, [[ 0, 1 ], [ 0, 2 ], [ 0, 1 ]]);
    expect(describe_(plan)).toEqual({ union: [
      { join: [ 'a@http://e0/', 'b@http://e1/' ]},
      { join: [ 'a@http://e0/', 'b@http://e2/' ]},
    ]});
  });

  it('extends each left assignment of an OPTIONAL with the union of its compatible right sources', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a OPTIONAL { ?x foaf:age ?b } }`);
    const analysis = analyzed(operation);
    const plan = new PlanBuilder(AF, analysis, SOURCES)
      .build(operation, [[ 0, 1 ], [ 0, 2 ], [ 1, undefined ]]);
    expect(describe_(plan)).toEqual({ union: [
      { leftjoin: [ 'a@http://e0/', { union: [ 'b@http://e1/', 'b@http://e2/' ]}]},
      { leftjoin: [ 'a@http://e1/', 'empty' ]},
    ]});
  });

  it('plans the branches of a UNION with the assignments binding them, and nothing without assignments', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { { ?x foaf:name ?a } UNION { ?x foaf:age ?b } }`);
    const analysis = analyzed(operation);
    const builder = new PlanBuilder(AF, analysis, SOURCES);
    expect(describe_(builder.build(operation, [[ 2, undefined ]]))).toEqual({ union: [ 'a@http://e2/', 'empty' ]});
    expect(describe_(builder.build(operation, []))).toEqual({ union: [ 'empty', 'empty' ]});
  });
});

describe('PlanBuilder with the plan sources', () => {
  it('joins the union of the sources of every pattern, over all the assignments', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a . ?x foaf:age ?b }`);
    const plan = new PlanBuilder(AF, analyzed(operation), SOURCES, 'sources')
      .build(operation, [[ 0, 1 ], [ 0, 2 ], [ 0, 1 ]]);
    expect(describe_(plan)).toEqual({ join: [ 'a@http://e0/', { union: [ 'b@http://e1/', 'b@http://e2/' ]}]});
  });

  it('left joins the union of the left sources with the union of the right sources', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a OPTIONAL { ?x foaf:age ?b } }`);
    const plan = new PlanBuilder(AF, analyzed(operation), SOURCES, 'sources')
      .build(operation, [[ 0, 1 ], [ 0, 2 ], [ 1, undefined ]]);
    expect(describe_(plan)).toEqual({ leftjoin: [
      { union: [ 'a@http://e0/', 'a@http://e1/' ]},
      { union: [ 'b@http://e1/', 'b@http://e2/' ]},
    ]});
  });

  it('plans nothing without assignments', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?a . ?x foaf:age ?b }`);
    expect(describe_(new PlanBuilder(AF, analyzed(operation), SOURCES, 'sources').build(operation, []))).toBe('empty');
  });
});

describe('FedUP', () => {
  it('summarizes IRIs as java.net.URI does, and literals as "any"', () => {
    expect(summarizeIri('http://user@Host.org:80/x')).toBe('http://Host.org');
    expect(summarizeIri('urn:x:y')).toBe('urn://null');
    expect(summarizeIri('http://bio2rdf_dataset%3Ax/y')).toBe('http://null');
    expect(summarizeIri('http://x.org/a b')).toBe(DO_NOT_CARE);
    expect(summarizedTerm(DF.literal('5', DF.namedNode('http://www.w3.org/2001/XMLSchema#int')))).toBe('"any"');
    expect(summarizedTerm(DF.variable('v'))).toBe('?v');
  });

  it('summarizes IRIs by authority, or by authority and first path segment with the path granularity', () => {
    expect(summarizedTerm(DF.namedNode('http://www.vendor0.fr/g3/Offer12'))).toBe('<http://www.vendor0.fr>');
    expect(summarizedTerm(DF.namedNode('http://www.vendor0.fr/g3/Offer12'), 'path')).toBe('<http://www.vendor0.fr/g3>');
    expect(summarizedTerm(DF.namedNode('http://www.vendor0.fr/Vendor0'), 'path')).toBe('<http://www.vendor0.fr>');
  });

  it('asks about patterns with a variable subject and an IRI object, or the reverse', () => {
    const patterns = analyzed(parse(`${PREFIXES} SELECT * WHERE {
      ?x a ex:User . ex:u foaf:knows ?y . ?x foaf:name "a" . ex:u foaf:knows ex:v . ?x ?p ?y }`)).patterns;
    expect(patterns.map(askable)).toEqual([ true, true, false, false, false ]);
  });
});
