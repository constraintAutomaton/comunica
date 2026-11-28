import { join } from 'node:path';
import { KeysInitQuery, KeysQueryOperation } from '@comunica/context-entries';
import { ActionContext, Bus } from '@comunica/core';
import type { IQuerySourceWrapper } from '@comunica/types';
import { Algebra } from '@comunica/utils-algebra';
import { getOperationSource } from '@comunica/utils-query-operation';
import type { ISourceSelectionStatistics } from '../lib/ActorOptimizeQueryOperationResultAwareSourceSelection';
import {
  ActorOptimizeQueryOperationResultAwareSourceSelection,
  KeysResultAwareSourceSelection,
} from '../lib/ActorOptimizeQueryOperationResultAwareSourceSelection';
import { DF, parse, PREFIXES } from './helpers';

const FOLDER = join(__dirname, 'fixtures', 'paper', 'lcg');
const E1 = 'http://e1.example/sparql';
const E2 = 'http://e2.example/sparql';

/** A source accepting triple patterns, as the exhaustive assignment needs. */
function source(url: string): IQuerySourceWrapper {
  return <IQuerySourceWrapper> <unknown> { source: {
    referenceValue: url,
    getSelectorShape: () => ({ type: 'operation', operation: { operationType: 'type', type: Algebra.Types.PATTERN }}),
  }};
}

function actor(strategy = 'sass'): ActorOptimizeQueryOperationResultAwareSourceSelection {
  return new ActorOptimizeQueryOperationResultAwareSourceSelection({
    name: 'actor',
    bus: new Bus({ name: 'bus' }),
    strategy,
    refine: true,
    conditions: true,
  });
}

/** The sources of the patterns of a plan, in depth-first order. */
function patternSources(operation: Algebra.Operation): string[] {
  if (operation.type === Algebra.Types.PATTERN) {
    return [ String(getOperationSource(operation)?.source.referenceValue ?? 'none') ];
  }
  if (operation.type === Algebra.Types.BGP) {
    return (<Algebra.Bgp> operation).patterns.flatMap(patternSources);
  }
  const inputs = (<{ input?: Algebra.Operation | Algebra.Operation[] }> operation).input;
  return (Array.isArray(inputs) ? inputs : inputs === undefined ? [] : [ inputs ]).flatMap(patternSources);
}

async function run(query: string, entries: Record<string, unknown>, strategy = 'sass'): Promise<{
  sources: string[];
  statistics: ISourceSelectionStatistics[];
}> {
  const statistics: ISourceSelectionStatistics[] = [];
  const output = await actor(strategy).run({
    operation: parse(`${PREFIXES} ${query}`),
    context: new ActionContext({
      [KeysInitQuery.dataFactory.name]: DF,
      [KeysResultAwareSourceSelection.statistics.name]: statistics,
      ...entries,
    }),
  });
  return { sources: patternSources(output.operation), statistics };
}

const BOTH = { [KeysQueryOperation.querySources.name]: [ source(E1), source(E2) ]};
const SUMMARY = { [KeysResultAwareSourceSelection.summary.name]: FOLDER };
const ONE = { [KeysQueryOperation.querySources.name]: [ source(E1) ]};
const AGE = 'SELECT * WHERE { ?x foaf:age ?a }';
const MINUS = 'SELECT * WHERE { ?x foaf:age ?a MINUS { ?x foaf:name ?n } }';

describe('ActorOptimizeQueryOperationResultAwareSourceSelection', () => {
  it.each([
    [ 'no summary', {}, BOTH, AGE, 1, [ E1, E2 ]],
    [ 'fewer than two sources', SUMMARY, ONE, AGE, 1, [ E1 ]],
    [ 'fewer than two sources', SUMMARY, {}, AGE, 1, [ 'none' ]],
    [ 'unsupported operation minus', SUMMARY, BOTH, MINUS, 0, [ E1, E2, E1, E2 ]],
  ])('assigns every source to every pattern with %s, and records the fallback', async(
    reason,
    summary,
    sources,
    query,
    patterns,
    expected,
  ) => {
    const { sources: assigned, statistics } = await run(query, { ...summary, ...sources });
    expect(assigned).toEqual(expected);
    expect(statistics).toEqual([{
      strategy: 'sass',
      fallback: reason,
      planningMilliseconds: expect.any(Number),
      patterns,
      assignments: 0,
      patternSources: 0,
    }]);
  });

  it('plans with the selected sources and records the statistics, with the trace when asked', async() => {
    const { sources, statistics } = await run('SELECT * WHERE { ?x foaf:age ?a . ?x a ex:User }', {
      ...SUMMARY,
      ...BOTH,
      [KeysResultAwareSourceSelection.trace.name]: true,
    });
    expect(sources).toEqual([ E1, E1 ]);
    expect(statistics).toHaveLength(1);
    expect(statistics[0]).toEqual(expect.objectContaining({
      strategy: 'sass',
      patterns: 2,
      assignments: 1,
      patternSources: 2,
      selectedSources: {
        '?x <http://xmlns.com/foaf/0.1/age> ?a': [ E1 ],
        '?x <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.org/User>': [ E1 ],
      },
      s3Assignments: 1,
    }));
    expect(statistics[0].pruning!.stages.map(stage => stage.stage))
      .toEqual([ 's1', 's1-conditionTwo', 's2', 's2-conditionTwo', 's3' ]);
  });

  it('selects the same sources from the shape index as from its LCGs', async() => {
    const index = join(__dirname, 'fixtures', 'paper', 'index', 'shape-index.ttl');
    const { sources, statistics } = await run('SELECT * WHERE { ?x foaf:name ?n . ?x foaf:givenName ?g }', {
      [KeysResultAwareSourceSelection.summary.name]: index,
      ...BOTH,
    });
    expect(sources).toEqual([]);
    expect(statistics[0]).toEqual(expect.objectContaining({ s1Assignments: 1, s2Assignments: 0, patternSources: 0 }));
  });

  it('records no trace by default, and no statistics without the statistics key', async() => {
    const { statistics } = await run('SELECT * WHERE { ?x foaf:age ?a }', { ...SUMMARY, ...BOTH });
    expect(statistics[0].pruning).toBeUndefined();
    const output = await actor().run({
      operation: parse(`${PREFIXES} SELECT * WHERE { ?x foaf:age ?a }`),
      context: new ActionContext({ [KeysInitQuery.dataFactory.name]: DF, ...SUMMARY, ...BOTH }),
    });
    expect(patternSources(output.operation)).toEqual([ E1 ]);
  });

  it('throws, instead of falling back, when the summary cannot be loaded', async() => {
    const missing = join(__dirname, 'fixtures', 'missing');
    await expect(run('SELECT * WHERE { ?x foaf:age ?a }', {
      [KeysResultAwareSourceSelection.summary.name]: missing,
      ...BOTH,
    })).rejects.toThrow(`cannot load the summary ${missing}/lcg.json`);
  });

  it('creates the strategy of its configuration, or fails for an unknown one', async() => {
    expect(actor('fedup').createStrategy('x.nq', false)).toBeResult();
    expect(actor('sass').createStrategy('folder', true)).toBeResult();
    expect(actor('other').createStrategy('x', false)).toBeError(new Error('unknown source selection strategy other'));
    await expect(run('SELECT * WHERE { ?x foaf:age ?a }', { ...SUMMARY, ...BOTH }, 'other'))
      .rejects.toThrow('unknown source selection strategy other');
  });

  it('never selects a source without a URL, since no summary graph can name it', async() => {
    const nameless = <IQuerySourceWrapper> <unknown> { source: { referenceValue: {}}};
    const { statistics } = await run('SELECT * WHERE { ?x foaf:age ?a }', {
      ...SUMMARY,
      [KeysQueryOperation.querySources.name]: [ source(E1), nameless ],
    });
    expect(statistics[0].selectedSources).toEqual({ '?x <http://xmlns.com/foaf/0.1/age> ?a': [ E1 ]});
  });
});
