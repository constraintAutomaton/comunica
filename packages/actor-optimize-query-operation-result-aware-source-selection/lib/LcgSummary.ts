// eslint-disable-next-line import/no-nodejs-modules
import { readFileSync } from 'node:fs';
import type * as RDF from '@rdfjs/types';
import { Parser } from 'n3';
import type { RdfStore } from 'rdf-stores';
import type { Result, SafePromise } from 'result-interface';
import { error, isError, result } from 'result-interface';
import { buildLcgs, readShapeIndex, toNQuads } from 'shex_to_summary';
import { loadSummary, storeFromNQuads } from './SummaryStore';

/** A pattern of IRIs: an exact IRI, or every IRI with a prefix. */
export type IriPattern = { prefix: string } | { exact: string };

/** A ShExJ node constraint, as written by shex-to-summary. */
export interface NodeConstraint {
  type: 'NodeConstraint';
  nodeKind?: 'iri' | 'bnode' | 'literal' | 'nonliteral';
  datatype?: string;
  values?: (string | Record<string, unknown>)[];
  mininclusive?: number;
  minexclusive?: number;
  maxinclusive?: number;
  maxexclusive?: number;
  [facet: string]: unknown;
}

export type Option =
  | { kind: 'reference'; shape: string }
  | { kind: 'value'; value: RDF.Term }
  | { kind: 'constraint'; constraint: NodeConstraint };

export interface Lcg {
  iri: string;
  level: 'coarse' | 'refined';
  shape: string;
  alternative: number | null;
  subject: string;
  endpoints: string[];
}

interface LcgFile {
  lcgs: Lcg[];
  identifiers: Record<string, ({ kind: 'value'; value: string } | Exclude<Option, { kind: 'value' }>)[]>;
  regions: { iri: string; shapes: string[] }[];
  entities: Record<string, IriPattern[]>;
  blankShapes: string[];
}

/**
 * The LCGs written by shex-to-summary (`lcg.json`, `lcg-coarse.nq`, `lcg-refined.nq`), and what the third stage
 * needs to know about the terms of their graphs.
 */
export class LcgSummary {
  public readonly lcgs = new Map<string, Lcg>();
  /** The refined LCGs of each coarse LCG: those of the same shape and subject. */
  public readonly refinements = new Map<string, string[]>();
  public readonly identifiers = new Map<string, Option[]>();
  public readonly regionShapes = new Map<string, string[]>();
  public readonly entities: Record<string, IriPattern[]>;
  public readonly blankShapes: Set<string>;

  private constructor(
    file: LcgFile,
    public readonly coarse: RdfStore,
    public readonly refined: RdfStore,
  ) {
    const coarseOf = new Map<string, string>();
    for (const lcg of file.lcgs) {
      this.lcgs.set(lcg.iri, lcg);
      if (lcg.level === 'coarse') {
        coarseOf.set(`${lcg.shape}\n${lcg.subject}`, lcg.iri);
      }
    }
    for (const lcg of file.lcgs) {
      if (lcg.level === 'refined') {
        const coarse = coarseOf.get(`${lcg.shape}\n${lcg.subject}`)!;
        this.refinements.set(coarse, [ ...this.refinements.get(coarse) ?? [], lcg.iri ]);
      }
    }
    for (const [ identifier, options ] of Object.entries(file.identifiers)) {
      this.identifiers.set(identifier, options.map(option => option.kind === 'value' ?
          { kind: 'value', value: parseTerm(option.value) } :
        option));
    }
    for (const region of file.regions) {
      this.regionShapes.set(region.iri, region.shapes);
    }
    this.entities = file.entities;
    this.blankShapes = new Set(file.blankShapes);
  }

  /**
   * Loads the LCGs of a summary; it never rejects, and gives an error when a file cannot be read. The summary is a
   * shape index (a \`.ttl\` file), whose LCGs are built with shex-to-summary, or a folder of LCGs it wrote.
   */
  public static async load(path: string): SafePromise<LcgSummary> {
    return path.endsWith('.ttl') ? LcgSummary.fromShapeIndex(path) : LcgSummary.fromFolder(path);
  }

  /** Builds the LCGs of a shape index, with the ASK reach it records, as \`shex-to-summary lcg\` writes them. */
  public static async fromShapeIndex(path: string): SafePromise<LcgSummary> {
    let file: LcgFile;
    let coarse: string;
    let refined: string;
    try {
      const { index, reach } = readShapeIndex(path);
      const lcgs = buildLcgs(index, reach);
      // The same JSON as lcg.json, so that both forms of a summary are read alike.
      file = <LcgFile> JSON.parse(JSON.stringify(lcgs));
      coarse = toNQuads(lcgs, 'coarse');
      refined = toNQuads(lcgs, 'refined');
    } catch (cause: unknown) {
      return error(new Error(`cannot load the shape index ${path}: ${(<Error> cause).message}`));
    }
    return LcgSummary.validated(path, file, storeFromNQuads(coarse), storeFromNQuads(refined));
  }

  /** Loads the LCGs written by \`shex-to-summary lcg\` into a folder. */
  public static async fromFolder(folder: string): SafePromise<LcgSummary> {
    let file: LcgFile;
    try {
      file = <LcgFile> JSON.parse(readFileSync(`${folder}/lcg.json`, 'utf8'));
    } catch (cause: unknown) {
      return error(new Error(`cannot load the summary ${folder}/lcg.json: ${(<Error> cause).message}`));
    }
    const coarse = await loadSummary(`${folder}/lcg-coarse.nq`);
    if (isError(coarse)) {
      return coarse;
    }
    const refined = await loadSummary(`${folder}/lcg-refined.nq`);
    if (isError(refined)) {
      return refined;
    }
    return LcgSummary.validated(folder, file, coarse.value, refined.value);
  }

  private static validated(path: string, file: LcgFile, coarse: RdfStore, refined: RdfStore): Result<LcgSummary> {
    const summary = new LcgSummary(file, coarse, refined);
    // The second stage replaces a coarse LCG by its refined LCGs: one without them would lose its solutions.
    const unrefined = file.lcgs.find(lcg => lcg.level === 'coarse' && !summary.refinements.has(lcg.iri));
    if (unrefined !== undefined) {
      return error(new Error(`invalid summary ${path}: the coarse LCG ${unrefined.iri} has no refined LCG`));
    }
    return result(summary);
  }

  /** Whether an IRI is in the region `ρ_R`: the shapes that can select it are exactly those of `R`. */
  public inRegion(iri: string, region: string): boolean {
    const shapes = this.regionShapes.get(region)!;
    const selecting = Object.entries(this.entities)
      .filter(([ , patterns ]) => patterns.some(pattern => matches(pattern, iri)))
      .map(([ shape ]) => shape);
    return selecting.length === shapes.length && selecting.every(shape => shapes.includes(shape));
  }
}

export function matches(pattern: IriPattern, iri: string): boolean {
  return 'exact' in pattern ? iri === pattern.exact : iri.startsWith(pattern.prefix);
}

/** Parses a term in N-Triples syntax. */
export function parseTerm(term: string): RDF.Term {
  return new Parser({ format: 'N-Triples' }).parse(`<urn:s> <urn:p> ${term} .`)[0].object;
}
