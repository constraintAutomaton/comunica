import type { IQuerySourceWrapper } from '@comunica/types';
import type { AlgebraFactory } from '@comunica/utils-algebra';
import { Algebra } from '@comunica/utils-algebra';
import { assignOperationSource } from '@comunica/utils-query-operation';
import type { QueryAnalysis } from './QueryAnalysis';

/**
 * A source assignment: for every pattern (by index), the index of its source, or undefined when the solution of
 * the summary does not bind the pattern (an unmatched OPTIONAL, or another UNION branch).
 */
export type Assignment = readonly (number | undefined)[];

/**
 * Builds the federated plan of a query from its source assignments, as FedUP's `SA2FedQPL` does:
 * - a join (or BGP) becomes the union, over the distinct assignments of its key patterns, of the join of its
 *   inputs planned with the assignments of that combination (the `mu{mj{...}}` plan);
 * - a left join becomes the union, over the distinct assignments of the key patterns of its left input, of the
 *   left join of the left input with its right input planned with every compatible assignment, so that a left
 *   solution is extended by every right solution it may have;
 * - a union keeps its branches, and a pattern alone becomes the union of its sources;
 * - the other operations keep their place.
 *
 * An operation without any assignment becomes an empty VALUES, which has no solution.
 */
export class PlanBuilder {
  public constructor(
    private readonly factory: AlgebraFactory,
    private readonly analysis: QueryAnalysis,
    private readonly sources: IQuerySourceWrapper[],
  ) {}

  public build(operation: Algebra.Operation, assignments: readonly Assignment[]): Algebra.Operation {
    switch (operation.type) {
      case Algebra.Types.PATTERN:
        return this.pattern(<Algebra.Pattern> operation, assignments);
      case Algebra.Types.BGP:
        return this.grouped(operation, assignments, group => this.join(
          (<Algebra.Bgp> operation).patterns.map(pattern => this.pattern(pattern, group)),
        ));
      case Algebra.Types.JOIN:
        return this.grouped(operation, assignments, group => this.join(
          (<Algebra.Join> operation).input.map(input => this.build(input, group)),
        ));
      case Algebra.Types.LEFT_JOIN: {
        const leftJoin = <Algebra.LeftJoin> operation;
        const [ left, right ] = leftJoin.input;
        return this.grouped(left, assignments, group => this.factory.createLeftJoin(
          this.build(left, group),
          this.build(right, group),
          leftJoin.expression,
        ));
      }
      case Algebra.Types.UNION:
        return this.factory.createUnion(
          (<Algebra.Union> operation).input.map(input => this.build(input, assignments)),
          false,
        );
      case Algebra.Types.VALUES:
        return operation;
      default:
        return <Algebra.Operation> {
          ...operation,
          input: this.build((<Algebra.Single> operation).input, assignments),
        };
    }
  }

  /** The union over the distinct assignments of the key patterns of `key`, of `plan` with those assignments. */
  private grouped(
    key: Algebra.Operation,
    assignments: readonly Assignment[],
    plan: (group: readonly Assignment[]) => Algebra.Operation,
  ): Algebra.Operation {
    const patterns = this.analysis.keyPatterns(key);
    const groups = new Map<string, Assignment[]>();
    for (const assignment of assignments) {
      const id = patterns.map(pattern => assignment[pattern] ?? '-').join(',');
      const group = groups.get(id);
      if (group === undefined) {
        groups.set(id, [ assignment ]);
      } else {
        group.push(assignment);
      }
    }
    return this.union([ ...groups.values() ].map(group => plan(group)));
  }

  private pattern(pattern: Algebra.Pattern, assignments: readonly Assignment[]): Algebra.Operation {
    const index = this.analysis.indexOf(pattern);
    const sources = new Set<number>();
    for (const assignment of assignments) {
      const source = assignment[index];
      if (source !== undefined) {
        sources.add(source);
      }
    }
    return this.union([ ...sources ].sort((left, right) => left - right)
      .map(source => assignOperationSource(pattern, this.sources[source])));
  }

  private join(operations: Algebra.Operation[]): Algebra.Operation {
    return operations.length === 1 ? operations[0] : this.factory.createJoin(operations, false);
  }

  private union(operations: Algebra.Operation[]): Algebra.Operation {
    if (operations.length === 0) {
      return this.factory.createValues([], []);
    }
    return operations.length === 1 ? operations[0] : this.factory.createUnion(operations, false);
  }
}
