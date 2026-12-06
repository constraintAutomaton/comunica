import { join } from 'node:path';
import { KeysHttp } from '@comunica/context-entries';
import { ActionContext } from '@comunica/core';
import { FedUpStrategy } from '../lib/FedUpStrategy';
import { analyzed, parse, source } from './helpers';

const SUMMARY = join(__dirname, 'fixtures', 'fedup', 'summary.nq');
const SOURCES = [ source('http://e0/'), source('http://e1/'), source('http://e2/') ];
const QUERY = 'SELECT * WHERE { ?x <http://p.org/name> ?n . ?x <http://p.org/knows> <http://b.org/z> }';

/** A fetch answering ASK queries: true for e0, false for e1, and `e2` for e2. */
function fetcher(e2: () => Promise<Response>): typeof fetch {
  return <typeof fetch> (async(input: string) => {
    if (input === 'http://e2/') {
      return e2();
    }
    return new Response(JSON.stringify({ boolean: input === 'http://e0/' }), { status: 200 });
  });
}

async function select(e2: () => Promise<Response>, trace: boolean): Promise<unknown> {
  const operation = parse(QUERY);
  return new FedUpStrategy(SUMMARY, trace).select(
    operation,
    analyzed(operation),
    SOURCES,
    new ActionContext({ [KeysHttp.fetch.name]: fetcher(e2) }),
  );
}

describe('FedUpStrategy', () => {
  it('restricts the asked pattern to the endpoints answering true, keeping one whose ASK query throws', async() => {
    await expect(select(() => Promise.reject(new Error('down')), true)).resolves.toBeResult({
      assignments: [[ 0, 0 ]],
      // The first selection of the file loads the summary, and records how long it took; the next ones do not.
      statistics: { summaryLoadTime: expect.any(Number), summarySolutions: 1, askQueries: 3, askErrors: 1 },
      trace: {
        patterns: [ '?x <http://p.org/name> ?n', '?x <http://p.org/knows> <http://b.org/z>' ],
        exhaustivePairs: 6,
        stages: [
          { stage: 'ask', pairsIn: 6, pairsOut: 5, removedPairs: [ '1 http://e1/' ], causes: { ask: 1 }, removed: [], removedTotal: 0 },
          { stage: 'summary', pairsIn: 5, pairsOut: 2, removedPairs: [ '0 http://e1/', '0 http://e2/', '1 http://e2/' ], causes: { summary: 3 }, removed: [], removedTotal: 0 },
        ],
      },
    });
  });

  it('keeps an endpoint whose ASK query fails with an HTTP error, without a trace by default', async() => {
    await expect(select(async() => new Response('', { status: 500 }), false)).resolves.toBeResult({
      assignments: [[ 0, 0 ]],
      statistics: { summarySolutions: 1, askQueries: 3, askErrors: 1 },
    });
  });

  it('without the ASK step, sends no ASK query and relies on the summary alone', async() => {
    const operation = parse(QUERY);
    const context = new ActionContext({
      [KeysHttp.fetch.name]: fetcher(() => Promise.reject(new Error('unexpected'))),
    });
    await expect(new FedUpStrategy(SUMMARY, true, false).select(operation, analyzed(operation), SOURCES, context))
      .resolves.toBeResult({
      // The summary tells without asking that e1 has no `knows`.
        assignments: [[ 0, 0 ]],
        statistics: { summarySolutions: 1 },
        trace: {
          patterns: [ '?x <http://p.org/name> ?n', '?x <http://p.org/knows> <http://b.org/z>' ],
          exhaustivePairs: 6,
          stages: [
            { stage: 'summary', pairsIn: 6, pairsOut: 2, removedPairs: [ '0 http://e1/', '0 http://e2/', '1 http://e1/', '1 http://e2/' ], causes: { summary: 4 }, removed: [], removedTotal: 0 },
          ],
        },
      });
  });

  it('drops a summary graph that is not a source of the query, and needs no fetch without asked patterns', async() => {
    const operation = parse('SELECT * WHERE { ?x <http://p.org/name> ?n }');
    await expect(new FedUpStrategy(SUMMARY).select(operation, analyzed(operation), SOURCES, new ActionContext()))
      .resolves
      .toBeResult({
        assignments: [[ 0 ], [ 1 ]],
        statistics: { summarySolutions: 3, askQueries: 0, askErrors: 0 },
      });
  });

  it('leaves an unmatched optional pattern unassigned', async() => {
    const operation = parse('SELECT * WHERE { ?x <http://p.org/name> ?n OPTIONAL { ?x <http://p.org/knows> ?y } }');
    await expect(new FedUpStrategy(SUMMARY).select(operation, analyzed(operation), SOURCES, new ActionContext()))
      .resolves
      .toBeResult({
        assignments: [[ 0, 0 ], [ 1, undefined ]],
        statistics: { summarySolutions: 3, askQueries: 0, askErrors: 0 },
      });
  });

  it('does not ask a source without a URL', async() => {
    const operation = parse(QUERY);
    const sources = [ ...SOURCES.slice(0, 2), <typeof SOURCES[0]> <unknown> { source: { referenceValue: {}}} ];
    await expect(new FedUpStrategy(SUMMARY).select(operation, analyzed(operation), sources, new ActionContext({
      [KeysHttp.fetch.name]: fetcher(() => Promise.reject(new Error('unexpected'))),
    }))).resolves.toBeResult({
      assignments: [[ 0, 0 ]],
      statistics: { summarySolutions: 1, askQueries: 3, askErrors: 0 },
    });
  });

  it('fails without rejecting when the summary cannot be read or parsed', async() => {
    const operation = parse(QUERY);
    const missing = join(__dirname, 'fixtures', 'fedup', 'missing.nq');
    await expect(new FedUpStrategy(missing).select(operation, analyzed(operation), SOURCES, new ActionContext()))
      .resolves
      .toBeError(new Error(`cannot load the summary ${missing}: ENOENT: no such file or directory, open '${missing}'`));
    const invalid = join(__dirname, 'fixtures', 'fedup', 'invalid.nq');
    await expect(new FedUpStrategy(invalid).select(operation, analyzed(operation), SOURCES, new ActionContext()))
      .resolves
      .toBeError(new Error(`cannot load the summary ${invalid}: Expected entity but got . on line 1.`));
  });
});
