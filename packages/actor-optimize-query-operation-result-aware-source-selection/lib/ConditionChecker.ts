import { Algebra } from '@comunica/utils-algebra';
import type * as RDF from '@rdfjs/types';
import type { IriPattern, LcgSummary, NodeConstraint, Option } from './LcgSummary';
import { variableName } from './SummaryQuery';

/**
 * The terms of the data that a term of an LCG stands for (the third stage of SASS): the IRIs of a region, the
 * blank nodes selected by a shape, the terms satisfying the constraint `C_O` of an identifier, or a term itself
 * (an allowed value, or a predicate).
 */
export type Range =
  | { kind: 'region'; region: string }
  | { kind: 'blank'; shape: string }
  | { kind: 'identifier'; options: Option[] }
  | { kind: 'term'; term: RDF.Term };

/** Three-valued truth: whether a condition holds for every term of the ranges, for none, or is not decided. */
export type Truth = 'true' | 'false' | 'unknown';

type Kind = 'iri' | 'bnode' | 'literal';
const ALL_KINDS: readonly Kind[] = [ 'iri', 'bnode', 'literal' ];

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
const NUMERIC = new Set([
  'integer',
  'decimal',
  'float',
  'double',
  'nonPositiveInteger',
  'negativeInteger',
  'long',
  'int',
  'short',
  'byte',
  'nonNegativeInteger',
  'unsignedLong',
  'unsignedInt',
  'unsignedShort',
  'unsignedByte',
  'positiveInteger',
].map(local => `${XSD}${local}`));
/** Datatypes whose literals are never numeric, so that comparing them with a number is an error. */
const NOT_NUMERIC = new Set([ `${XSD}string`, RDF_LANG_STRING, `${XSD}boolean`, `${XSD}anyURI` ]);
/**
 * Datatypes whose value is their lexical form, so that two literals are equal only when their lexical forms (and
 * language tags, ignoring case) are. Other datatypes have several lexical forms per value (`"1"` and `"true"` for
 * `xsd:boolean`, time zones for `xsd:dateTime`...), which stores may canonicalize, so that their literals of the same
 * datatype may always be equal.
 */
const LEXICAL = new Set([ `${XSD}string`, RDF_LANG_STRING, `${XSD}anyURI` ]);

/** At most this many choices of ranges are tried for the variables of a filter. */
const MAX_CHOICES = 64;

/**
 * A partial decision procedure for the conditions of the third stage: it answers `false` only when a condition
 * certainly has no solution in the ranges, and `unknown` otherwise, so that a solution is only removed when it
 * cannot contribute an answer.
 *
 * Numeric datatypes are treated as one: stores differ in how they keep them (Oxigraph stores `"1"^^xsd:int` as
 * `"1"^^xsd:integer`, QLever keeps `xsd:int`), so that a constant of the query can have another numeric datatype
 * than the one of its shape and still match an endpoint.
 */
export class ConditionChecker {
  public constructor(private readonly summary: LcgSummary) {}

  /** The range of a term of an LCG. */
  public range(term: RDF.Term): Range {
    if (term.termType === 'NamedNode') {
      if (this.summary.regionShapes.has(term.value)) {
        return { kind: 'region', region: term.value };
      }
      const options = this.summary.identifiers.get(term.value);
      if (options !== undefined) {
        return { kind: 'identifier', options };
      }
      if (this.summary.blankShapes.has(term.value)) {
        return { kind: 'blank', shape: term.value };
      }
    }
    return { kind: 'term', term };
  }

  /** Whether a range may contain a term. */
  public mayContain(range: Range, term: RDF.Term): boolean {
    switch (range.kind) {
      case 'region':
        return term.termType === 'NamedNode' && this.summary.inRegion(term.value, range.region);
      case 'blank':
        return term.termType === 'BlankNode';
      case 'term':
        return mayEqual(range.term, term);
      case 'identifier':
        return range.options.some(option => optionMayContain(option, term));
    }
  }

  /** Whether two ranges may share a term. */
  public mayIntersect(left: Range, right: Range): boolean {
    if (left.kind === 'term') {
      return this.mayContain(right, left.term);
    }
    if (right.kind === 'term') {
      return this.mayContain(left, right.term);
    }
    if (left.kind === 'identifier' && right.kind === 'identifier') {
      return left.options.some(option => right.options.some(other => this.optionsMayIntersect(option, other)));
    }
    if (left.kind === 'identifier' || right.kind === 'identifier') {
      const [ identifier, other ] = <[{ kind: 'identifier'; options: Option[] }, Range]>
        (left.kind === 'identifier' ? [ left, right ] : [ right, left ]);
      return identifier.options.some(option => this.optionMayIntersectEntity(option, other));
    }
    if (left.kind === 'region' && right.kind === 'region') {
      return left.region === right.region;
    }
    // Blank nodes of two shapes may coincide; an IRI of a region is not a blank node.
    return left.kind === 'blank' && right.kind === 'blank';
  }

  /**
   * The truth of a filter expression when each variable `v` lies in one of the ranges of `ranges(v)`, which all
   * contain its value; it is false when it is false for one choice of a range per variable.
   */
  public filter(expression: Algebra.Expression, ranges: ReadonlyMap<string, readonly Range[]>): Truth {
    const variables = [ ...new Set(expressionVariables(expression)) ];
    if (variables.some(variable => (ranges.get(variable)?.length ?? 0) === 0)) {
      return 'unknown';
    }
    let choices: Map<string, Range>[] = [ new Map() ];
    for (const variable of variables) {
      choices = choices.flatMap(choice => ranges.get(variable)!.map(range => new Map(choice).set(variable, range)))
        .slice(0, MAX_CHOICES);
    }
    const truths = choices.map(choice => this.truth(expression, choice));
    if (truths.includes('false')) {
      return 'false';
    }
    return truths.every(truth => truth === 'true') ? 'true' : 'unknown';
  }

  private truth(expression: Algebra.Expression, ranges: ReadonlyMap<string, Range>): Truth {
    const known = <Algebra.KnownExpression> expression;
    if (known.subType !== Algebra.ExpressionTypes.OPERATOR) {
      return 'unknown';
    }
    const operator = known.operator.toLowerCase();
    const args = known.args;
    switch (operator) {
      case '&&': {
        const truths = args.map(arg => this.truth(arg, ranges));
        return truths.includes('false') ? 'false' : (truths.every(truth => truth === 'true') ? 'true' : 'unknown');
      }
      case '||': {
        const truths = args.map(arg => this.truth(arg, ranges));
        return truths.includes('true') ? 'true' : (truths.every(truth => truth === 'false') ? 'false' : 'unknown');
      }
      case '!':
        // The negation of an error is an error, so only a true argument decides.
        return this.truth(args[0], ranges) === 'true' ? 'false' : 'unknown';
      case 'bound':
        return 'true';
      case 'isiri':
      case 'isuri':
        return this.kindTest(args[0], ranges, 'iri');
      case 'isblank':
        return this.kindTest(args[0], ranges, 'bnode');
      case 'isliteral':
        return this.kindTest(args[0], ranges, 'literal');
      case '=':
      case 'sameterm':
        return this.equality(args[0], args[1], ranges);
      case 'in': {
        const [ left, ...right ] = args;
        return right.every(arg => this.equality(left, arg, ranges) === 'false') ? 'false' : 'unknown';
      }
      case '<':
      case '>':
      case '<=':
      case '>=':
        return this.comparison(operator, args[0], args[1], ranges);
      case 'strstarts':
        return this.startsWith(args[0], args[1], ranges);
      case 'regex':
        return this.regex(args, ranges);
      default:
        return 'unknown';
    }
  }

  private kindTest(argument: Algebra.Expression, ranges: ReadonlyMap<string, Range>, kind: Kind): Truth {
    const range = rangeOf(argument, ranges);
    if (range === undefined) {
      return 'unknown';
    }
    const kinds = this.kinds(range);
    if (!kinds.includes(kind)) {
      return 'false';
    }
    return kinds.length === 1 ? 'true' : 'unknown';
  }

  private equality(left: Algebra.Expression, right: Algebra.Expression, ranges: ReadonlyMap<string, Range>): Truth {
    const [ range, constant ] = rangeAndConstant(left, right, ranges);
    if (range === undefined || constant === undefined) {
      return 'unknown';
    }
    return this.mayContain(range, constant) ? 'unknown' : 'false';
  }

  private comparison(
    operator: string,
    left: Algebra.Expression,
    right: Algebra.Expression,
    ranges: ReadonlyMap<string, Range>,
  ): Truth {
    const leftRange = rangeOf(left, ranges);
    const constant = constantOf(right);
    if (leftRange === undefined || constant === undefined) {
      const flipped = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' }[operator]!;
      return rangeOf(right, ranges) !== undefined && constantOf(left) !== undefined ?
        this.comparison(flipped, right, left, ranges) :
        'unknown';
    }
    const number = numericValue(constant);
    if (number === undefined) {
      return 'unknown';
    }
    const possible = (interval: Interval | 'none' | 'any'): boolean => {
      if (interval === 'any') {
        return true;
      }
      return interval !== 'none' && intervalAllows(interval, operator, number);
    };
    return this.numericIntervals(leftRange).some(interval => possible(interval)) ? 'unknown' : 'false';
  }

  /**
   * The numeric values a range may take, as intervals: `none` for a part that is never numeric (so that a
   * numeric comparison is an error), `any` for a part that is not decided.
   */
  private numericIntervals(range: Range): (Interval | 'none' | 'any')[] {
    switch (range.kind) {
      case 'region':
      case 'blank':
        return [ 'none' ];
      case 'term': {
        const value = numericValue(range.term);
        if (value !== undefined) {
          return [{ min: value, max: value, minOpen: false, maxOpen: false }];
        }
        const undecided = range.term.termType === 'Literal' && !NOT_NUMERIC.has(range.term.datatype.value);
        return undecided ? [ 'any' ] : [ 'none' ];
      }
      case 'identifier':
        return range.options.map((option) => {
          if (option.kind === 'reference') {
            return 'none';
          }
          if (option.kind === 'value') {
            return this.numericIntervals({ kind: 'term', term: option.value })[0];
          }
          return constraintInterval(option.constraint);
        });
    }
  }

  private startsWith(
    argument: Algebra.Expression,
    prefixExpression: Algebra.Expression,
    ranges: ReadonlyMap<string, Range>,
  ): Truth {
    const prefix = constantOf(prefixExpression);
    const known = <Algebra.KnownExpression> argument;
    if (prefix?.termType !== 'Literal' || known.subType !== Algebra.ExpressionTypes.OPERATOR ||
      known.operator.toLowerCase() !== 'str') {
      return 'unknown';
    }
    const range = rangeOf(known.args[0], ranges);
    if (range?.kind === 'region') {
      // An IRI of the region is selected by every shape of the region.
      const shapes = this.summary.regionShapes.get(range.region)!;
      return shapes.every(shape => this.summary.entities[shape].some(pattern => overlaps(pattern, prefix.value))) ?
        'unknown' :
        'false';
    }
    if (range?.kind === 'term' && range.term.termType === 'NamedNode') {
      return range.term.value.startsWith(prefix.value) ? 'true' : 'false';
    }
    if (range?.kind === 'blank') {
      // STR of a blank node is an error.
      return 'false';
    }
    return 'unknown';
  }

  /** A regular expression `^c...` without metacharacters and flags is a prefix test. */
  private regex(args: Algebra.Expression[], ranges: ReadonlyMap<string, Range>): Truth {
    const pattern = constantOf(args[1]);
    if (args.length !== 2 || pattern?.termType !== 'Literal' || !/^\^[^\\.^$|?*+()[\]{}]*$/u.test(pattern.value)) {
      return 'unknown';
    }
    const prefix: Algebra.TermExpression = {
      type: Algebra.Types.EXPRESSION,
      subType: Algebra.ExpressionTypes.TERM,
      term: { ...pattern, value: pattern.value.slice(1) },
    };
    return this.startsWith(args[0], prefix, ranges);
  }

  private kinds(range: Range): Kind[] {
    switch (range.kind) {
      case 'region':
        return [ 'iri' ];
      case 'blank':
        return [ 'bnode' ];
      case 'term':
        return [ termKind(range.term) ];
      case 'identifier':
        return ALL_KINDS.filter(kind => range.options.some((option) => {
          if (option.kind === 'reference') {
            return kind !== 'literal';
          }
          return option.kind === 'value' ?
            termKind(option.value) === kind :
            constraintKinds(option.constraint).includes(kind);
        }));
    }
  }

  /** Whether an option of an identifier may admit an IRI of a region or a blank node of a shape. */
  private optionMayIntersectEntity(option: Option, entity: Range): boolean {
    if (option.kind === 'reference') {
      return true;
    }
    if (option.kind === 'value') {
      return this.mayContain(entity, option.value);
    }
    const kinds = constraintKinds(option.constraint);
    if (entity.kind === 'blank') {
      return kinds.includes('bnode');
    }
    if (!kinds.includes('iri')) {
      return false;
    }
    const values = option.constraint.values;
    if (values === undefined) {
      return true;
    }
    return values.some(value => typeof value === 'string' ?
      entity.kind === 'region' && this.summary.inRegion(value, entity.region) :
      value.type === 'IriStem' || value.type === 'IriStemRange');
  }

  private optionsMayIntersect(left: Option, right: Option): boolean {
    if (left.kind === 'reference' || right.kind === 'reference') {
      return true;
    }
    if (left.kind === 'value') {
      return optionMayContain(right, left.value);
    }
    if (right.kind === 'value') {
      return optionMayContain(left, right.value);
    }
    const kinds = constraintKinds(left.constraint).filter(kind => constraintKinds(right.constraint).includes(kind));
    if (kinds.length === 0) {
      return false;
    }
    const { datatype: leftType } = left.constraint;
    const { datatype: rightType } = right.constraint;
    if (leftType !== undefined && rightType !== undefined && !compatibleDatatypes(leftType, rightType)) {
      return false;
    }
    const leftInterval = constraintInterval(left.constraint);
    const rightInterval = constraintInterval(right.constraint);
    if (typeof leftInterval === 'object' && typeof rightInterval === 'object') {
      return intervalsOverlap(leftInterval, rightInterval);
    }
    return true;
  }
}

interface Interval {
  min: number;
  max: number;
  minOpen: boolean;
  maxOpen: boolean;
}

function constraintInterval(constraint: NodeConstraint): Interval | 'none' | 'any' {
  if (!constraintKinds(constraint).includes('literal')) {
    return 'none';
  }
  if (constraint.datatype === undefined || !NUMERIC.has(constraint.datatype)) {
    return constraint.datatype !== undefined && NOT_NUMERIC.has(constraint.datatype) ? 'none' : 'any';
  }
  const interval: Interval = {
    min: Number.NEGATIVE_INFINITY,
    max: Number.POSITIVE_INFINITY,
    minOpen: false,
    maxOpen: false,
  };
  if (typeof constraint.mininclusive === 'number') {
    interval.min = constraint.mininclusive;
  }
  if (typeof constraint.minexclusive === 'number' && constraint.minexclusive >= interval.min) {
    interval.min = constraint.minexclusive;
    interval.minOpen = true;
  }
  if (typeof constraint.maxinclusive === 'number') {
    interval.max = constraint.maxinclusive;
  }
  if (typeof constraint.maxexclusive === 'number' && constraint.maxexclusive <= interval.max) {
    interval.max = constraint.maxexclusive;
    interval.maxOpen = true;
  }
  return interval;
}

/** Whether a value of the interval may satisfy `value <operator> number`. */
function intervalAllows(interval: Interval, operator: string, number: number): boolean {
  switch (operator) {
    case '<':
      return interval.min < number;
    case '<=':
      return interval.minOpen ? interval.min < number : interval.min <= number;
    case '>':
      return interval.max > number;
    default:
      return interval.maxOpen ? interval.max > number : interval.max >= number;
  }
}

function intervalsOverlap(left: Interval, right: Interval): boolean {
  const below = (upper: Interval, lower: Interval): boolean => upper.max < lower.min ||
    (upper.max === lower.min && (upper.maxOpen || lower.minOpen));
  return !below(left, right) && !below(right, left);
}

function constraintKinds(constraint: NodeConstraint): Kind[] {
  let kinds: Kind[] = [ ...ALL_KINDS ];
  switch (constraint.nodeKind) {
    case 'iri':
      kinds = [ 'iri' ];
      break;
    case 'bnode':
      kinds = [ 'bnode' ];
      break;
    case 'literal':
      kinds = [ 'literal' ];
      break;
    case 'nonliteral':
      kinds = [ 'iri', 'bnode' ];
      break;
    default:
  }
  if (constraint.datatype !== undefined) {
    kinds = kinds.filter(kind => kind === 'literal');
  }
  if (constraint.values !== undefined) {
    const valueKinds = new Set<Kind>(constraint.values.map(value => typeof value === 'string' ||
      value.type === 'IriStem' || value.type === 'IriStemRange' ?
      'iri' :
      'literal'));
    kinds = kinds.filter(kind => valueKinds.has(kind));
  }
  return kinds;
}

function optionMayContain(option: Option, term: RDF.Term): boolean {
  switch (option.kind) {
    case 'reference':
      return true;
    case 'value':
      return mayEqual(option.value, term);
    case 'constraint':
      return constraintMayContain(option.constraint, term);
  }
}

function constraintMayContain(constraint: NodeConstraint, term: RDF.Term): boolean {
  if (!constraintKinds(constraint).includes(termKind(term))) {
    return false;
  }
  if (constraint.datatype !== undefined && term.termType === 'Literal' &&
    !compatibleDatatypes(constraint.datatype, term.datatype.value)) {
    return false;
  }
  if (constraint.values !== undefined && !constraint.values.some(value => valueMayEqual(value, term))) {
    return false;
  }
  const interval = constraintInterval(constraint);
  const number = numericValue(term);
  if (typeof interval === 'object' && number !== undefined) {
    return intervalAllows(interval, '>=', number) && intervalAllows(interval, '<=', number);
  }
  return true;
}

function valueMayEqual(value: string | Record<string, unknown>, term: RDF.Term): boolean {
  if (typeof value === 'string') {
    return term.termType === 'NamedNode' && term.value === value;
  }
  if (value.type === 'IriStem' || value.type === 'IriStemRange') {
    return term.termType === 'NamedNode' &&
      (typeof value.stem !== 'string' || term.value.startsWith(value.stem));
  }
  if (typeof value.value === 'string' && term.termType === 'Literal') {
    if (typeof value.language === 'string') {
      return term.value === value.value && term.language === value.language.toLowerCase();
    }
    const datatype = typeof value.type === 'string' ? value.type : `${XSD}string`;
    return literalsMayEqual(value.value, datatype, '', term);
  }
  // Literal stems and language ranges are not decided.
  return term.termType === 'Literal';
}

function mayEqual(left: RDF.Term, right: RDF.Term): boolean {
  if (left.termType !== right.termType) {
    return false;
  }
  if (left.termType === 'BlankNode') {
    return true;
  }
  if (left.termType === 'Literal') {
    return literalsMayEqual(left.value, left.datatype.value, left.language, <RDF.Literal> right);
  }
  return left.value === right.value;
}

/** Whether a literal, given by its lexical form, datatype and language, may have the value of another one. */
function literalsMayEqual(value: string, datatype: string, language: string, term: RDF.Literal): boolean {
  if (!compatibleDatatypes(datatype, term.datatype.value)) {
    return false;
  }
  if (NUMERIC.has(datatype)) {
    return numericEqual(value, term.value);
  }
  if (LEXICAL.has(datatype)) {
    return value === term.value && language.toLowerCase() === term.language.toLowerCase();
  }
  return true;
}

/** Whether two numeric lexical forms may have the same value (an invalid form is not decided). */
function numericEqual(left: string, right: string): boolean {
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  return Number.isNaN(leftNumber) || Number.isNaN(rightNumber) || leftNumber === rightNumber;
}

function compatibleDatatypes(left: string, right: string): boolean {
  return left === right || (NUMERIC.has(left) && NUMERIC.has(right));
}

function numericValue(term: RDF.Term): number | undefined {
  if (term.termType !== 'Literal' || !NUMERIC.has(term.datatype.value)) {
    return undefined;
  }
  const value = Number(term.value);
  return Number.isNaN(value) ? undefined : value;
}

function termKind(term: RDF.Term): Kind {
  return term.termType === 'NamedNode' ? 'iri' : (term.termType === 'BlankNode' ? 'bnode' : 'literal');
}

/** Whether some IRI matches a pattern and starts with a prefix. */
function overlaps(pattern: IriPattern, prefix: string): boolean {
  return 'exact' in pattern ?
    pattern.exact.startsWith(prefix) :
    pattern.prefix.startsWith(prefix) || prefix.startsWith(pattern.prefix);
}

function rangeOf(expression: Algebra.Expression, ranges: ReadonlyMap<string, Range>): Range | undefined {
  const known = <Algebra.KnownExpression> expression;
  if (known.subType === Algebra.ExpressionTypes.TERM &&
    (known.term.termType === 'Variable' || known.term.termType === 'BlankNode')) {
    return ranges.get(variableName(known.term));
  }
  return undefined;
}

function constantOf(expression: Algebra.Expression): RDF.Term | undefined {
  const known = <Algebra.KnownExpression> expression;
  if (known.subType === Algebra.ExpressionTypes.TERM &&
    (known.term.termType === 'NamedNode' || known.term.termType === 'Literal')) {
    return known.term;
  }
  return undefined;
}

function rangeAndConstant(
  left: Algebra.Expression,
  right: Algebra.Expression,
  ranges: ReadonlyMap<string, Range>,
): [Range | undefined, RDF.Term | undefined] {
  const range = rangeOf(left, ranges);
  return range === undefined ? [ rangeOf(right, ranges), constantOf(left) ] : [ range, constantOf(right) ];
}

/** The variables of an expression. */
export function expressionVariables(expression: Algebra.Expression): string[] {
  const known = <Algebra.KnownExpression> expression;
  switch (known.subType) {
    case Algebra.ExpressionTypes.TERM:
      return known.term.termType === 'Variable' || known.term.termType === 'BlankNode' ?
          [ variableName(known.term) ] :
          [];
    case Algebra.ExpressionTypes.OPERATOR:
    case Algebra.ExpressionTypes.NAMED:
      return known.args.flatMap(arg => expressionVariables(arg));
    default:
      return [];
  }
}
