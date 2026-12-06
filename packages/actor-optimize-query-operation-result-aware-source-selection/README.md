# Comunica Result-Aware Source Selection Optimize Query Operation Actor

Assigns sources to the triple patterns of a query from the solutions of a rewritten query over a summary
(result-aware source selection), and builds the federated plan from them. Two strategies share the plan building:

- `fedup`: a port of FedUP (Aimonier-Davat et al., WWW 2024, https://github.com/GDD-Nantes/fedup), over its
  summary `ψ_h` with modulo 0;
- `sass`: shape-aware source selection (SASS), over the LCGs of a shape index.

The summaries are built by [shex-to-summary](../../external/shex-to-summary), a git submodule of this repository
at `external/shex-to-summary`: `fedup` writes the FedUP summary, and `lcg` writes the LCGs. The actor depends on it
as a `file:` package (`shex_to_summary`) and imports its `summarizeIri`, so a query constant is summarized by the
same code as the data.

```sh
git submodule update --init external/shex-to-summary
(cd external/shex-to-summary && bun install --frozen-lockfile && bun run build)
yarn install
```

The package is an ES module, which Node.js (22.12 or later) loads with `require`. Jest cannot, so `jest.config.ts`
maps it to its TypeScript source.

## Install

The actor replaces `assign-sources-exhaustive` on the optimize-query-operation bus and extends it. When it cannot
select sources, it falls back to the exhaustive assignment, which assigns every source to every pattern, and records
the reason in the statistics (`fallback`):
- no summary is given in the context;
- fewer than two sources are queried;
- the query uses an operation outside the handled subset (the reason names it, `unsupported operation minus`).

A summary that is given but cannot be loaded is an error, never a fallback, so that a wrong path cannot silently turn
the engine into the exhaustive one. The failures are values of
[result-interface](https://github.com/constraintAutomaton/result-interface-ts) (`Result`, `SafePromise`): the query
analysis gives the reason a query is not handled, loading a summary and selecting sources fail without rejecting, and
the actor turns a failure into the error of the query.

The configs in `config/` import the default config of `@comunica/config-query-sparql` and override that actor:

| Config | Strategy | Stages |
|--------|----------|--------|
| `config-fedup.json` | `fedup` | ASK queries, then the summary |
| `config-sass-s1.json` | `sass` | ASK queries, then S1 |
| `config-sass-s12.json` | `sass` | ASK queries, then S1, S2 |
| `config-sass.json` | `sass` | ASK queries, then S1, S2, S3 |
| `config-fedup-fedx.json`, `config-sass-fedx.json` | `fedup`, `sass` | as `config-fedup.json` and `config-sass.json`, with the plan `sources` |

Every config sends the query-time ASK queries of FedUP (`ask: true`, `QueryTimeAsk`): they check the constants of the
query against the data, which no summary of bounded size holds, so both strategies are compared with the same step.
The option can be turned off in a config, for a strategy relying on its summary alone. Every config also names its
plan (`plan`, below): the plan of FedUP (`assignments`), except the two `-fedx` configs, which plan as FedX does
(`sources`).

```js
import { QueryEngineFactory } from '@comunica/query-sparql';

const engine = await new QueryEngineFactory().create({ configPath: '.../config/config-sass.json' });
const statistics = [];
await engine.queryBindings(query, {
  sources: endpoints.map(value => ({ type: 'sparql', value })),
  '@comunica/actor-optimize-query-operation-result-aware-source-selection:summary': '/path/to/shape-index.ttl',
  '@comunica/actor-optimize-query-operation-result-aware-source-selection:statistics': statistics,
});
```

The context entries are:
- `…:summary`, the path of the summary. For `fedup` it is the N-Quads file. For `sass` it is the **shape index**
  (`shape-index.ttl`, written by `shex-to-summary shape-index`, with its ASK reach if any): the actor builds its LCGs
  with shex-to-summary when it first loads it, once per process. A folder holding `lcg.json`, `lcg-coarse.nq` and
  `lcg-refined.nq` (`shex-to-summary lcg`) is also accepted; both give the same LCGs.
- `…:statistics`, optional, an array that receives one record per selection. A record holds:
  - the planning time;
  - the number of assignments and of (pattern, source) pairs;
  - the sources of every pattern;
  - the counters of the strategy: `askQueries` and `askErrors` when the ASK queries are sent, and for SASS the
    solutions and assignments per stage;
  - `summaryLoadTime`, in the record of the selection that loaded the summary (once per process): reading
    the FedUP summary, or reading a shape index and building its LCGs. The planning time of that selection
    includes it.
- `…:trace`, optional, `false` by default: the record also holds `pruning`, what each stage pruned (below).

A summary graph names a source by the source's URL.

## Handled queries

The handled operations are:
- basic graph patterns, joins, UNION and OPTIONAL;
- FILTER and BIND without EXISTS;
- VALUES;
- the solution modifiers, and a projection or a grouping above them.

Anything else falls back to the exhaustive assignment. This includes SERVICE, GRAPH, MINUS, property paths,
subqueries and EXISTS.

## How it works

1. **Analysis** (`QueryAnalysis`):
   - indexes the patterns;
   - marks the optional ones (inside the right operand of an OPTIONAL);
   - finds the key patterns of every operation, those that every solution of the operation matches.
2. **Summary query** (`SummaryQuery`):
   - every pattern `tp_i` becomes `GRAPH ?g_i { tp_i' }`;
   - joins, unions and OPTIONAL are kept;
   - filters and modifiers are removed, which only adds solutions;
   - a strategy can restrict the graphs of a pattern, or the terms of a variable, within that pattern.
3. **Strategy**: it returns the assignments, a source per pattern, from the solutions. Optional or other-branch
   patterns are left undefined.
4. **Plan** (`PlanBuilder`), by the option `plan` of the config:
   - `assignments`, after FedUP's `SA2FedQPL`:
     - a join or BGP becomes the union, over the distinct assignments of its key patterns, of the join of its
       inputs planned with those assignments;
     - an OPTIONAL becomes the union, over the left assignments, of the left join with the union of the compatible
       right assignments;
     - a pattern becomes the union of its sources.
   - `sources`, as FedX does: the plan of the query, with every pattern sent to the union of its sources over all
     the assignments, which Comunica then optimizes as a whole, as it does stock's plan (join order, bind joins,
     LIMIT). It evaluates every combination of the sources of the patterns; a combination that no assignment allows
     has no solution, since the selection keeps every combination with a solution, so both plans give the same
     solutions with the same multiplicities.

   The following optimize actors still run on the plan (join-bgp, filter-pushdown, group-sources...).

### `fedup` (`FedUpStrategy`)

- Constants are summarized like the data: an IRI becomes `<scheme>://<host>` with the semantics of `java.net.URI`,
  and a literal becomes `"any"`.
- A pattern with a variable subject and an IRI object, or the reverse, is asked to every endpoint with an ASK
  query, and its graph is restricted to the endpoints that answer true.
- One deviation from FedUP is deliberate: an ASK query that fails keeps the endpoint, where FedUP drops it.

### `sass` (`SassStrategy`, `ConditionChecker`)

- **ASK queries**, with `ask`. The ASK step of FedUP above, shared (`QueryTimeAsk`): a pattern asked about is
  restricted, in every stage, to the LCGs with an endpoint that answered true, within the summary query, so that an
  OPTIONAL part that no endpoint has stays unmatched; an LCG shared by several endpoints is expanded to those that
  answered true only.

- **Rewriting.** Constants in subject or object position become `x_c`. The variables never in subject position
  become a fresh variable per object occurrence.
- **S1.** Computes the solutions over the coarse LCGs. Each LCG `ℓ` is expanded to its endpoints `E(ℓ)`, then
  condition (ii) is checked: two patterns with the same subject sent to the same endpoint use the same LCG.
- **S2.** Computes the solutions over the refined LCGs of the coarse LCGs used in S1, with condition (ii) again.
- **S3.** Keeps a solution unless one of its conditions certainly fails:
  - `x_c = c`;
  - the equalities between the fresh variables;
  - the filters.

  The checker (`ConditionChecker`) handles these terms:

  | Term | Range |
  |------|-------|
  | region | its IRIs, tested exactly with the patterns of the shapes |
  | identifier | its constraint `C_O`: node kinds, datatypes, numeric facets, value sets and IRI stems |
  | other | the term itself (an allowed value) |

  It decides these parts of filters:
  - `&&`, `||` and `!`;
  - comparisons with numbers;
  - `=`, `sameTerm` and `IN`;
  - `isIRI`, `isLiteral` and `isBlank`;
  - `STRSTARTS(STR(?v), …)`, and a `REGEX` that is a prefix test.

  Anything else is unknown, and the solution is kept.

Soundness choices beyond the paper (which defines the stages for a BGP with filters):
- **Mandatory patterns only.** Condition (ii) and S3 only constrain mandatory patterns. Over the LCGs, a query
  with OPTIONAL binds its optional part whenever the LCGs allow it. Pruning such a solution because of its optional
  part would therefore lose the answers in which the optional part is unmatched.
- **Filter scope.** A filter is only used when each of its variables is bound by a mandatory key pattern of its
  scope in the solution.
- **Constants before enumeration.** The condition `x_c = c` is checked before the solutions are enumerated, as a
  restriction of `x_c` within its pattern to the LCG terms whose range may contain `c`. This filters single
  matches, which is sound inside OPTIONAL too, and avoids enumerating the matches that S3 would remove.
- **Projection.** The solutions are projected on the graph variables and on the variables that S3 reads.
- **Numeric datatypes.** They are compatible with each other. Stores differ in how they keep integer-derived types:
  Oxigraph turns `xsd:int` into `xsd:integer`, and QLever keeps `xsd:int`.

## Pruning trace

With `…:trace`, `pruning` lists the stages in order. Each stage maps the (pattern, source) pairs before it to the pairs
after it, and attributes each removed pair to the cause of the first removed assignment using it:

| Strategy | Stage | Causes |
|----------|-------|--------|
| `fedup` | `ask` | `ask`: the endpoint answered false |
| `fedup` | `summary` | `summary`: no solution of the summary assigns the pair |
| `sass` | `ask` | `ask`: the endpoint answered false (with `ask`) |
| `sass` | `s1` | `summary`, or `s3:constant <c>` |
| `sass` | `s1-conditionTwo`, `s2-conditionTwo` | `conditionTwo i j`: patterns `i` and `j` would use two LCGs |
| `sass` | `s2` | `refined LCGs`: no solution over the refined LCGs |
| `sass` | `s3` | `s3:equality ?v`, or `s3:filter <filter>` |

The pairs of `s1` are those of the exhaustive assignment, or those kept by `ask`. The condition `x_c = c` restricts `x_c` inside the summary
query, so its pruning is measured on each pattern with a constant alone, without and with the restriction. A stage
lists at most 200 removed assignments (`removed`) and counts all of them (`removedTotal`). The pruning of the ASK reach
is the difference between two experiments, one with the LCGs built without it and one with.

## Tests

```sh
npx jest packages/actor-optimize-query-operation-result-aware-source-selection
```

The tests cover every line and branch of `lib/` (the repository requires 100%), with exact expected values.
- The paper's running example (`test/fixtures/paper`, built by shex-to-summary from the shapes of the paper):
  - S2 removes `?x foaf:name ?n . ?x foaf:givenName ?g`, through condition (ii) over the refined LCGs;
  - S3 removes `?x foaf:age ?a FILTER(?a > 200)`, a join on an object whose identifiers share no term, and constants
    outside their region.
- OPTIONAL and UNION: condition (ii), filters and constants inside or around them keep the answers in which the
  optional part is unmatched; nested OPTIONAL, OPTIONAL inside UNION, filters inside one branch or one group.
- The condition checker on a dedicated summary (`test/fixtures/checker`): every range kind, facet, value set, stem and
  filter form, including literals of datatypes with several lexical forms per value.
- FedUP: ASK answers, failed ASK queries, summary graphs that are not sources, unreadable summaries.
- The actor: the fallbacks, the errors, the strategies and the trace.
