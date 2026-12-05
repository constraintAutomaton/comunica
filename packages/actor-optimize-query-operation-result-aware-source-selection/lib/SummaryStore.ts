// eslint-disable-next-line import/no-nodejs-modules
import { createReadStream } from 'node:fs';
import { QueryEngine } from '@comunica/query-sparql-rdfjs-lite';
import type * as RDF from '@rdfjs/types';
import { Parser, StreamParser } from 'n3';
import { RdfStore } from 'rdf-stores';
import type { SafePromise } from 'result-interface';
import { error, result } from 'result-interface';

const stores = new Map<string, SafePromise<RdfStore>>();
let engine: QueryEngine | undefined;

/**
 * Loads an N-Quads summary into an in-memory store, once per file. It never rejects: a file that cannot be read
 * or parsed gives an error, which is not cached, so that a corrected file is loaded on the next query.
 */
export function loadSummary(path: string): SafePromise<RdfStore> {
  let store = stores.get(path);
  if (store === undefined) {
    store = new Promise((resolve) => {
      const loaded = RdfStore.createDefault();
      const parser = new StreamParser({ format: 'N-Quads' });
      const fail = (cause: Error): void => {
        stores.delete(path);
        resolve(error(new Error(`cannot load the summary ${path}: ${cause.message}`)));
      };
      createReadStream(path)
        .on('error', fail)
        .pipe(parser)
        .on('data', (quad: RDF.Quad) => loaded.addQuad(quad))
        .on('error', fail)
        .on('end', () => resolve(result(loaded)));
    });
    stores.set(path, store);
  }
  return store;
}

/** Whether the summary of a file is loaded or being loaded. */
export function isSummaryLoaded(path: string): boolean {
  return stores.has(path);
}

/** A store of N-Quads held in memory, such as the LCGs built from a shape index. */
export function storeFromNQuads(text: string): RdfStore {
  const store = RdfStore.createDefault();
  for (const quad of new Parser({ format: 'N-Quads' }).parse(text)) {
    store.addQuad(quad);
  }
  return store;
}

/** Evaluates a SELECT query over a summary store. */
export async function evaluate(store: RdfStore, query: string): Promise<RDF.Bindings[]> {
  engine ??= new QueryEngine();
  return (await engine.queryBindings(query, { sources: [ store ]})).toArray();
}

/**
 * Evaluates a SELECT query over a summary store, handing each solution to `each` as it is produced, so that the
 * solutions are never all held in memory: a query over the LCGs can have millions of them.
 */
export async function evaluateEach(store: RdfStore, query: string, each: (bindings: RDF.Bindings) => void):
Promise<void> {
  engine ??= new QueryEngine();
  for await (const bindings of await engine.queryBindings(query, { sources: [ store ]})) {
    each(bindings);
  }
}
