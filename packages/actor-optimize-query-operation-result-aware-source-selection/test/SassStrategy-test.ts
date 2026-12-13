import { join } from 'node:path';
import { KeysHttp } from '@comunica/context-entries';
import { ActionContext } from '@comunica/core';
import { isError } from 'result-interface';
import { Rewriting, SassStrategy } from '../lib/SassStrategy';
import type { IPruningTrace } from '../lib/Trace';
import { analyzed, CONTEXT, parse, PREFIXES, source } from './helpers';

// The running example of the paper: ex:UserShape stored by e1, ex:HobbyShape and ex:ClubShape by e2, built by
// shex-to-summary into test/fixtures/paper/lcg (without the ASK reach).
const FOLDER = join(__dirname, 'fixtures', 'paper', 'lcg');
const E1 = 'http://e1.example/sparql';
const E2 = 'http://e2.example/sparql';
const SOURCES = [ source(E1), source(E2) ];

async function select(query: string, refine = true, conditions = true, trace = false): Promise<{
  assignments: (number | undefined)[][];
  statistics: Record<string, number>;
  trace?: IPruningTrace;
}> {
  const operation = parse(`${PREFIXES} ${query}`);
  const analysis = analyzed(operation);
  const selection = await new SassStrategy(FOLDER, { refine, conditions, trace })
    .select(operation, analysis, SOURCES, CONTEXT);
  if (isError(selection)) {
    throw selection.error;
  }
  return {
    assignments: selection.value.assignments.map(assignment => [ ...assignment ])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    statistics: selection.value.statistics,
    trace: selection.value.trace,
  };
}

describe('summary load', () => {
  it('records the time of the selection that builds the LCGs of a shape index, and not of the next ones', async() => {
    const index = join(__dirname, 'fixtures', 'paper', 'index', 'shape-index.ttl');
    const operation = parse(`${PREFIXES} SELECT * WHERE { ?x foaf:name ?n }`);
    const strategy = new SassStrategy(index, { refine: true, conditions: true, trace: false });
    const statistics = async(): Promise<string[]> => {
      const selection = await strategy.select(operation, analyzed(operation), SOURCES, CONTEXT);
      return Object.keys((<{ value: { statistics: Record<string, number> }}> selection).value.statistics);
    };
    const stages = [
      's1Solutions',
      's1Assignments',
      's2Solutions',
      's2Assignments',
      's3Assignments',
      's3RemovedSolutions',
    ];
    await expect(statistics()).resolves.toEqual([ 'summaryLoadTime', ...stages ]);
    await expect(statistics()).resolves.toEqual(stages);
  });
});

describe('Rewriting', () => {
  it('replaces constants by x_c and splits the variables never in subject position', () => {
    const operation = parse(`${PREFIXES} SELECT * WHERE {
      ?x foaf:knows ?y . ?y foaf:name ?n . ?x foaf:name ?n . ?x a ex:User }`);
    const rewriting = new Rewriting(analyzed(operation));
    const terms = [ 0, 1, 2, 3 ].map(pattern => [ 'subject', 'object' ]
      .map(position => rewriting.names.get(`${pattern} ${position}`)));
    expect(terms).toEqual([
      [ 'x', 'y' ],
      [ 'y', '__o1' ],
      [ 'x', '__o2' ],
      [ 'x', '__o3' ],
    ]);
    expect(rewriting.constants.map(constant => constant.term.value)).toEqual([ 'http://example.org/User' ]);
    expect([ ...rewriting.variables.get('n')! ]).toEqual([
      { name: '__o1', pattern: 1 },
      { name: '__o2', pattern: 2 },
    ]);
  });
});

describe('Rewriting with blocks', () => {
  function names(query: string, patterns: number): (string | undefined)[][] {
    const rewriting = new Rewriting(analyzed(parse(`${PREFIXES} SELECT * WHERE { ${query} }`)));
    return Array.from({ length: patterns }, (_, pattern) => pattern).map(pattern => [ 'subject', 'object' ]
      .map(position => rewriting.names.get(`${pattern} ${position}`)));
  }

  it('splits the objects of a variable that is a subject only in an OPTIONAL operand', () => {
    expect(names('?a foaf:name ?y . ?b foaf:givenName ?y OPTIONAL { ?y foaf:knows ?z }', 3)).toEqual([
      [ 'a', '__o0' ],
      [ 'b', '__o1' ],
      [ 'y', '__o2' ],
    ]);
  });

  it('splits the objects of a variable that is a subject only in another UNION branch', () => {
    expect(names('{ ?a foaf:name ?y . ?b foaf:givenName ?y } UNION { ?y foaf:knows ?z }', 3)).toEqual([
      [ 'a', '__o0' ],
      [ 'b', '__o1' ],
      [ 'y', '__o2' ],
    ]);
  });

  it('keeps a single uncovered object of a variable that is a subject in an OPTIONAL operand', () => {
    expect(names('?a foaf:knows ?y OPTIONAL { ?y foaf:knows ?z }', 2)).toEqual([
      [ 'a', 'y' ],
      [ 'y', '__o1' ],
    ]);
  });

  it('keeps an object in an OPTIONAL operand whose variable is a subject in an enclosing block', () => {
    expect(names('?y foaf:knows ?z OPTIONAL { ?a foaf:knows ?y }', 2)).toEqual([
      [ 'y', '__o0' ],
      [ 'a', 'y' ],
    ]);
  });
});

describe('SassStrategy on the running example', () => {
  it('sends a user query to e1', async() => {
    expect((await select('SELECT * WHERE { ?x foaf:age ?a . ?x a ex:User }')).assignments).toEqual([[ 0, 0 ]]);
  });

  it('keeps foaf:name ?n . foaf:givenName ?g in S1 and removes it in S2, since no alternative has both', async() => {
    const query = 'SELECT * WHERE { ?x foaf:name ?n . ?x foaf:givenName ?g }';
    const coarse = await select(query, false, false);
    expect(coarse.assignments).toEqual([[ 0, 0 ]]);
    expect(coarse.statistics.s1Assignments).toBe(1);
    const refined = await select(query, true, false);
    expect(refined.assignments).toEqual([]);
    expect(refined.statistics.s2Assignments).toBe(0);
  });

  it('removes ?x foaf:age ?a FILTER(?a > 200) in S3, since the identifier of foaf:age is at most 150', async() => {
    const query = 'SELECT * WHERE { ?x foaf:age ?a FILTER(?a > 200) }';
    expect((await select(query, true, false)).assignments).toEqual([[ 0 ]]);
    expect((await select(query)).assignments).toEqual([]);
    expect((await select('SELECT * WHERE { ?x foaf:age ?a FILTER(?a > 100) }')).assignments).toEqual([[ 0 ]]);
  });

  it('sends foaf:name to both endpoints, but only to e2 for a hobby name with an xsd:string constant', async() => {
    expect((await select('SELECT * WHERE { ?x foaf:name ?n }')).assignments).toEqual([[ 0 ], [ 1 ]]);
    // "Chess" is a plain literal, admitted by LITERAL (users) and xsd:string (hobbies).
    expect((await select('SELECT * WHERE { ?x foaf:name "Chess" }')).assignments).toEqual([[ 0 ], [ 1 ]]);
    // An integer is admitted by LITERAL only.
    expect((await select('SELECT * WHERE { ?x foaf:name 3 }')).assignments).toEqual([[ 0 ]]);
  });

  it('joins a club with its members on e1 and e2 through the region of the users', async() => {
    expect((await select('SELECT * WHERE { ?c ex:member ?u . ?u foaf:age ?a }')).assignments).toEqual([[ 1, 0 ]]);
    // A hobby has no age: the join through ex:practices has no solution.
    expect((await select('SELECT * WHERE { ?c ex:practices ?h . ?h foaf:age ?a }')).assignments).toEqual([]);
  });

  it('refutes a constant outside the region of its position', async() => {
    expect((await select('SELECT * WHERE { <http://e2.example/hobby/1> foaf:age ?a }')).assignments).toEqual([]);
    expect((await select('SELECT * WHERE { <http://e1.example/user/1> foaf:age ?a }')).assignments)
      .toEqual([[ 0 ]]);
  });

  it('does not prune the left part of an OPTIONAL because of a condition on its optional part', async() => {
    const query = 'SELECT * WHERE { ?x a ex:User OPTIONAL { ?x foaf:age ?a FILTER(?a > 200) } }';
    expect((await select(query)).assignments).toEqual([[ 0, 0 ]]);
  });

  it('refutes isIRI on a literal and STRSTARTS outside the region', async() => {
    expect((await select('SELECT * WHERE { ?x foaf:age ?a FILTER(isIRI(?a)) }')).assignments).toEqual([]);
    expect((await select('SELECT * WHERE { ?x foaf:age ?a FILTER(STRSTARTS(STR(?x), "http://e2.example/")) }'))
      .assignments).toEqual([]);
    expect((await select('SELECT * WHERE { ?x foaf:age ?a FILTER(STRSTARTS(STR(?x), "http://e1.example/u")) }'))
      .assignments).toEqual([[ 0 ]]);
  });
});

describe('SassStrategy with OPTIONAL and UNION', () => {
  it('keeps a user with a name only: condition (ii) does not compare an optional pattern', async() => {
    // In S2, the name is in the first alternative of ex:UserShape and the given name in the second, so the
    // solution over the LCGs binds both to different LCGs; the answers without a given name still need e1.
    const query = 'SELECT * WHERE { ?x foaf:name ?n OPTIONAL { ?x foaf:givenName ?g } }';
    expect((await select(query)).assignments).toEqual([[ 0, 0 ], [ 1, undefined ]]);
  });

  it('does not use a filter on a variable that only an optional pattern binds', async() => {
    const query = 'SELECT * WHERE { ?x a ex:User OPTIONAL { ?x foaf:age ?a } FILTER(!BOUND(?a) || ?a > 200) }';
    expect((await select(query)).assignments).toEqual([[ 0, 0 ]]);
  });

  it('still refutes a filter on a mandatory pattern of a query with OPTIONAL', async() => {
    const query = 'SELECT * WHERE { ?x foaf:age ?a OPTIONAL { ?x foaf:name ?n } FILTER(?a > 200) }';
    expect((await select(query, true, false)).assignments).toEqual([[ 0, 0 ]]);
    expect((await select(query)).assignments).toEqual([]);
  });

  it('restricts a constant inside OPTIONAL to its pattern, keeping the left part', async() => {
    // "abc" is no integer, so foaf:age "abc" has no match, and the users are kept without it.
    expect((await select('SELECT * WHERE { ?x a ex:User OPTIONAL { ?x foaf:age "abc" } }')).assignments)
      .toEqual([[ 0, undefined ]]);
    // 3 is a literal, admitted by foaf:name LITERAL.
    expect((await select('SELECT * WHERE { ?x a ex:User OPTIONAL { ?x foaf:name 3 } }')).assignments)
      .toEqual([[ 0, 0 ]]);
  });

  it('plans OPTIONAL inside a UNION branch, ignoring the condition of the OPTIONAL', async() => {
    const query = `SELECT * WHERE {
      { ?x a ex:User OPTIONAL { ?x foaf:age ?a FILTER(?a > 200) } } UNION { ?c a ex:Club } }`;
    expect((await select(query)).assignments).toEqual([[ 0, 0, undefined ], [ undefined, undefined, 1 ]]);
  });

  it('refutes a filter inside one UNION branch only', async() => {
    const query = 'SELECT * WHERE { { ?x foaf:age ?a FILTER(?a > 200) } UNION { ?c a ex:Club } }';
    expect((await select(query)).assignments).toEqual([[ undefined, 1 ]]);
  });

  it('keeps a nested OPTIONAL whose inner condition is refutable', async() => {
    const query = `SELECT * WHERE {
      ?c a ex:Club OPTIONAL { ?c ex:member ?u OPTIONAL { ?u foaf:age ?a FILTER(?a > 200) } } }`;
    expect((await select(query)).assignments).toEqual([[ 1, 1, 0 ]]);
  });
});

/** A stage of a trace that lists no removed assignment. */
function stage(name: string, pairsIn: number, pairsOut: number, removedPairs: string[], causes: Record<string, number>):
Record<string, unknown> {
  return { stage: name, pairsIn, pairsOut, removedPairs, causes, removed: [], removedTotal: 0 };
}

describe('SassStrategy pruning trace', () => {
  const E1_ = E1;
  const E2_ = E2;

  it('attributes name + givenName to the summary in S1, and to condition (ii) over the refined LCGs in S2', async() => {
    // Over the refined LCGs, the name matches the first alternative and the given name the second, joined on the
    // region of the users; condition (ii) then removes the assignment sending both patterns to e1.
    const { trace } = await select('SELECT * WHERE { ?x foaf:name ?n . ?x foaf:givenName ?g }', true, true, true);
    expect(trace).toEqual({
      patterns: [ '?x <http://xmlns.com/foaf/0.1/name> ?n', '?x <http://xmlns.com/foaf/0.1/givenName> ?g' ],
      exhaustivePairs: 4,
      stages: [
        stage('s1', 4, 2, [ `0 ${E2_}`, `1 ${E2_}` ], { summary: 2 }),
        stage('s1-conditionTwo', 2, 2, [], {}),
        stage('s2', 2, 2, [], {}),
        {
          ...stage('s2-conditionTwo', 2, 0, [ `0 ${E1_}`, `1 ${E1_}` ], { 'conditionTwo 0 1': 2 }),
          removed: [{ assignment: [ E1_, E1_ ], cause: 'conditionTwo 0 1' }],
          removedTotal: 1,
        },
        stage('s3', 0, 0, [], {}),
      ],
    });
  });

  it('attributes foaf:age > 200 to the filter in S3', async() => {
    const { trace } = await select('SELECT * WHERE { ?x foaf:age ?a FILTER(?a > 200) }', true, true, true);
    const cause = 's3:filter (?a > "200"^^<http://www.w3.org/2001/XMLSchema#integer>)';
    expect(trace!.stages.map(stage => [ stage.stage, stage.removedPairs, stage.causes, stage.removedTotal ]))
      .toEqual([
        [ 's1', [ `0 ${E2_}` ], { summary: 1 }, 0 ],
        [ 's1-conditionTwo', [], {}, 0 ],
        [ 's2', [], {}, 0 ],
        [ 's2-conditionTwo', [], {}, 0 ],
        [ 's3', [ `0 ${E1_}` ], { [cause]: 1 }, 2 ],
      ]);
    expect(trace!.stages[4].removed).toEqual([
      { assignment: [ E1_ ], cause },
      { assignment: [ E1_ ], cause },
    ]);
  });

  it('attributes a pair to a constant outside the region, measured on its pattern alone', async() => {
    const { trace } = await select('SELECT * WHERE { <http://e2.example/hobby/1> foaf:age ?a }', false, true, true);
    expect(trace!.stages.map(stage => [ stage.stage, stage.removedPairs, stage.causes ])).toEqual([
      [ 's1', [ `0 ${E1_}`, `0 ${E2_}` ], { 's3:constant <http://e2.example/hobby/1>': 1, summary: 1 }],
      [ 's1-conditionTwo', [], {}],
      [ 's3', [], {}],
    ]);
  });
});

describe('SassStrategy equalities between the fresh variables of a variable', () => {
  it('removes a join on an object whose identifiers share no term, and traces the variable', async() => {
    // ?v is never a subject: its two occurrences become fresh variables, bound to xsd:integer (age, at most 150)
    // and to LITERAL (user names) or xsd:string (hobby names). An integer is never an xsd:string.
    const query = 'SELECT * WHERE { ?x foaf:age ?v . ?y foaf:name ?v }';
    expect((await select(query, true, false)).assignments).toEqual([[ 0, 0 ], [ 0, 1 ]]);
    const { assignments, trace } = await select(query, true, true, true);
    expect(assignments).toEqual([[ 0, 0 ]]);
    expect(trace!.stages.at(-1)!.causes).toEqual({ 's3:equality ?v': 1 });
    expect(trace!.stages.at(-1)!.removedPairs).toEqual([ `1 ${E2}` ]);
  });
});

describe('the query-time ASK step', () => {
  // The LCGs of the paper, with ex:HobbyShape stored by both e1 and e2.
  const SHARED = join(__dirname, 'fixtures', 'shared');

  /** A fetch answering the ASK queries with \`answer(endpoint, query)\`, which throws for a failed query. */
  function fetcher(answer: (endpoint: string, query: string) => boolean): typeof fetch {
    return <typeof fetch> (async(input: string, init: RequestInit) => {
      const query = new URLSearchParams(<string> init.body).get('query')!;
      return new Response(JSON.stringify({ boolean: answer(input, query) }), { status: 200 });
    });
  }

  async function ask(
    folder: string,
    query: string,
    answer: (endpoint: string, query: string) => boolean,
    options: { conditions?: boolean; trace?: boolean } = {},
  ): Promise<unknown> {
    const operation = parse(`${PREFIXES} ${query}`);
    const selection = await new SassStrategy(folder, {
      refine: true,
      conditions: options.conditions ?? true,
      ask: true,
      trace: options.trace ?? false,
    }).select(operation, analyzed(operation), SOURCES, new ActionContext({ [KeysHttp.fetch.name]: fetcher(answer) }));
    if (isError(selection)) {
      throw selection.error;
    }
    const { summaryLoadTime: _loadTime, ...statistics } = selection.value.statistics;
    return { assignments: selection.value.assignments, statistics, trace: selection.value.trace };
  }

  it('expands an LCG shared by two endpoints to the one whose ASK query answers true only', async() => {
    await expect(ask(SHARED, 'SELECT * WHERE { ?h a ex:Hobby }', endpoint => endpoint === E2, { trace: true }))
      .resolves.toEqual({
        assignments: [[ 1 ]],
        statistics: {
          askQueries: 2,
          askErrors: 0,
          s1Solutions: 1,
          s1Assignments: 1,
          s2Solutions: 1,
          s2Assignments: 1,
          s3Assignments: 1,
          s3RemovedSolutions: 0,
        },
        trace: {
          patterns: [ '?h <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.org/Hobby>' ],
          exhaustivePairs: 2,
          stages: [
            { stage: 'ask', pairsIn: 2, pairsOut: 1, removedPairs: [ `0 ${E1}` ], causes: { ask: 1 }, removed: [], removedTotal: 0 },
            ...[ 's1', 's1-conditionTwo', 's2', 's2-conditionTwo', 's3' ].map(stage =>
              ({ stage, pairsIn: 1, pairsOut: 1, removedPairs: [], causes: {}, removed: [], removedTotal: 0 })),
          ],
        },
      });
  });

  it('keeps an endpoint whose ASK query fails', async() => {
    await expect(ask(SHARED, 'SELECT * WHERE { ?h a ex:Hobby }', (endpoint) => {
      if (endpoint === E1) {
        throw new Error('down');
      }
      return true;
    })).resolves.toEqual({
      assignments: [[ 0 ], [ 1 ]],
      statistics: {
        askQueries: 2,
        askErrors: 1,
        s1Solutions: 1,
        s1Assignments: 2,
        s2Solutions: 1,
        s2Assignments: 2,
        s3Assignments: 2,
        s3RemovedSolutions: 0,
      },
      trace: undefined,
    });
  });

  it('leaves an optional part that no endpoint has unmatched, instead of removing the solution', async() => {
    const query = 'SELECT * WHERE { ?u a ex:User OPTIONAL { ?u ex:hobby ?h . ?h a ex:Hobby } }';
    await expect(ask(FOLDER, query, (endpoint, sent) => endpoint === E1 && sent.includes('User')))
      .resolves.toEqual({
        assignments: [[ 0, undefined, undefined ]],
        statistics: {
          askQueries: 4,
          askErrors: 0,
          s1Solutions: 1,
          s1Assignments: 1,
          // The two alternatives of ex:UserShape, two refined LCGs.
          s2Solutions: 2,
          s2Assignments: 1,
          s3Assignments: 1,
          s3RemovedSolutions: 0,
        },
        trace: undefined,
      });
  });
});
