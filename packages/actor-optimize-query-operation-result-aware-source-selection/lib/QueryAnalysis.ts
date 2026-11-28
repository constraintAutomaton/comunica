import { Algebra } from '@comunica/utils-algebra';
import type { Result } from 'result-interface';
import { error, result } from 'result-interface';

/**
 * The triple patterns of a query and the structure the source selection relies on.
 *
 * A pattern is *mandatory* when it is not inside the right operand of a left join (OPTIONAL). A mandatory
 * pattern that a solution of the summary binds is matched by every answer that this solution represents, so
 * conditions on it can prune the solution. A condition on an optional pattern cannot: pruning the solution would
 * also lose the answers in which the optional part is unmatched.
 */
export class QueryAnalysis {
  /** The triple patterns, in depth-first order; a pattern is identified by its index. */
  public readonly patterns: Algebra.Pattern[] = [];
  public readonly mandatory: boolean[] = [];
  private readonly indexes = new Map<Algebra.Operation, number>();

  private constructor() {}

  /**
   * Analyzes a query, or fails with the reason when it uses an operation the source selection does not handle, in
   * which case every pattern must be assigned every source.
   */
  public static analyze(operation: Algebra.Operation): Result<QueryAnalysis, string> {
    const analysis = new QueryAnalysis();
    const unsupported = analysis.visit(operation, true, true);
    return unsupported === undefined ? result(analysis) : error(unsupported);
  }

  public indexOf(pattern: Algebra.Operation): number {
    const index = this.indexes.get(pattern);
    if (index === undefined) {
      throw new Error('unknown pattern');
    }
    return index;
  }

  /**
   * The patterns of an operation that every one of its solutions matches when the operation has solutions:
   * those reached without entering the right operand of a left join. Union branches are included, since a
   * solution of the summary only binds the patterns of one branch.
   */
  public keyPatterns(operation: Algebra.Operation): number[] {
    switch (operation.type) {
      case Algebra.Types.PATTERN:
        return [ this.indexOf(operation) ];
      case Algebra.Types.BGP:
        return (<Algebra.Bgp> operation).patterns.map(pattern => this.indexOf(pattern));
      case Algebra.Types.JOIN:
      case Algebra.Types.UNION:
        return (<Algebra.Multi> operation).input.flatMap(input => this.keyPatterns(input));
      case Algebra.Types.LEFT_JOIN:
        return this.keyPatterns((<Algebra.LeftJoin> operation).input[0]);
      case Algebra.Types.VALUES:
        return [];
      default:
        return this.keyPatterns((<Algebra.Single> operation).input);
    }
  }

  /**
   * @param operation The operation to visit.
   * @param mandatory Whether the operation is outside every right operand of a left join.
   * @param modifiers Whether every ancestor is a solution modifier, so that a projection or a grouping can be
   *                  ignored: a nested one hides variables, which ignoring it would wrongly join.
   */
  private visit(operation: Algebra.Operation, mandatory: boolean, modifiers: boolean): string | undefined {
    switch (operation.type) {
      case Algebra.Types.PATTERN:
        return this.addPattern(<Algebra.Pattern> operation, mandatory);
      case Algebra.Types.BGP:
        return first((<Algebra.Bgp> operation).patterns, pattern => this.addPattern(pattern, mandatory));
      case Algebra.Types.JOIN:
      case Algebra.Types.UNION:
        return first((<Algebra.Multi> operation).input, input => this.visit(input, mandatory, false));
      case Algebra.Types.LEFT_JOIN: {
        const leftJoin = <Algebra.LeftJoin> operation;
        return (leftJoin.expression === undefined ? undefined : unsupportedExpression(leftJoin.expression)) ??
          this.visit(leftJoin.input[0], mandatory, false) ??
          this.visit(leftJoin.input[1], false, false);
      }
      case Algebra.Types.FILTER:
        return unsupportedExpression((<Algebra.Filter> operation).expression) ??
          this.visit((<Algebra.Filter> operation).input, mandatory, modifiers);
      case Algebra.Types.EXTEND:
        return unsupportedExpression((<Algebra.Extend> operation).expression) ??
          this.visit((<Algebra.Extend> operation).input, mandatory, modifiers);
      case Algebra.Types.ORDER_BY:
        return first((<Algebra.OrderBy> operation).expressions, expression => unsupportedExpression(expression)) ??
          this.visit((<Algebra.OrderBy> operation).input, mandatory, modifiers);
      case Algebra.Types.DISTINCT:
      case Algebra.Types.REDUCED:
      case Algebra.Types.SLICE:
        return this.visit((<Algebra.Single> operation).input, mandatory, modifiers);
      case Algebra.Types.PROJECT:
      case Algebra.Types.GROUP:
        return modifiers ?
          this.visit((<Algebra.Single> operation).input, mandatory, modifiers) :
          `nested ${operation.type}`;
      case Algebra.Types.VALUES:
        return undefined;
      default:
        return `unsupported operation ${operation.type}`;
    }
  }

  private addPattern(pattern: Algebra.Pattern, mandatory: boolean): string | undefined {
    if (pattern.graph.termType !== 'DefaultGraph') {
      return 'named graph';
    }
    if ([ pattern.subject, pattern.predicate, pattern.object ].some(term => term.termType === 'Quad')) {
      return 'quoted triple';
    }
    this.indexes.set(pattern, this.patterns.length);
    this.patterns.push(pattern);
    this.mandatory.push(mandatory);
    return undefined;
  }
}

/** The first reason given by \`check\` for an item, or undefined. */
function first<T>(items: readonly T[], check: (item: T) => string | undefined): string | undefined {
  for (const item of items) {
    const reason = check(item);
    if (reason !== undefined) {
      return reason;
    }
  }
  return undefined;
}

/** Why an expression is not handled: EXISTS, whose patterns would escape the source selection. */
function unsupportedExpression(expression: Algebra.Expression): string | undefined {
  const known = <Algebra.KnownExpression> expression;
  switch (known.subType) {
    case Algebra.ExpressionTypes.EXISTENCE:
      return 'EXISTS';
    case Algebra.ExpressionTypes.OPERATOR:
    case Algebra.ExpressionTypes.NAMED:
      return first(known.args, argument => unsupportedExpression(argument));
    case Algebra.ExpressionTypes.AGGREGATE:
      return unsupportedExpression(known.expression);
    default:
      return undefined;
  }
}
