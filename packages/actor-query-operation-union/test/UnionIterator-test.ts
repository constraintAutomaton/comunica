import { AsyncIterator, UnionIterator } from 'asynciterator';

/**
 * The union of this actor is asynciterator's UnionIterator, fixed in external/asynciterator, to which the root
 * package.json resolves asynciterator. When a source ends while the union reads it, the union removes it from its
 * sources while iterating over them, and asynciterator 3.10.0 then skips the next source. If that source was
 * already readable, it emits no new `readable` event, and the union never reads it again: the query never ends.
 * This happens with joins whose last read ends them, such as a hash join over in-memory sources.
 */

/** A source that ends as soon as it is read, as a hash join whose right side ended does. */
class EndsWhenRead extends AsyncIterator<number> {
  public constructor() {
    super();
    this.readable = true;
  }

  public override read(): number | null {
    this._end();
    return null;
  }
}

/** A readable source that only emits `readable` once, when it is created. */
class AlreadyReadable extends AsyncIterator<number> {
  private readonly items: number[];

  public constructor(items: number[]) {
    super();
    this.items = [ ...items ];
    this.readable = true;
  }

  public override read(): number | null {
    const item = this.items.shift();
    if (item === undefined) {
      this._end();
      return null;
    }
    return item;
  }
}

/** The items of an iterator, or 'stuck' if it does not end within a second. */
async function itemsOrStuck(iterator: AsyncIterator<number>): Promise<number[] | 'stuck'> {
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<'stuck'>((resolve) => {
    timer = setTimeout(() => resolve('stuck'), 1000);
  });
  const result = await Promise.race([ iterator.toArray(), stuck ]);
  clearTimeout(timer);
  return result;
}

/** Waits until the `readable` events emitted so far have been dispatched. */
async function flushEvents(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
}

describe('UnionIterator', () => {
  it('reads every source of a union', async() => {
    const sources = [ new AlreadyReadable([ 1, 2 ]), new AlreadyReadable([ 3 ]) ];
    const union = new UnionIterator(sources, { autoStart: false });
    await expect(itemsOrStuck(union)).resolves.toEqual([ 1, 3, 2 ]);
  });

  it('reads a readable source that follows a source ending while it is read', async() => {
    // The `readable` event of this source is dispatched before the union listens to it.
    const readable = new AlreadyReadable([ 1, 2 ]);
    await flushEvents();
    const union = new UnionIterator([ new EndsWhenRead(), readable ], { autoStart: false });
    await expect(itemsOrStuck(union)).resolves.toEqual([ 1, 2 ]);
  });

  it('reads a readable source that follows two sources ending while they are read', async() => {
    const readable = new AlreadyReadable([ 1, 2 ]);
    await flushEvents();
    const union = new UnionIterator([ new EndsWhenRead(), new EndsWhenRead(), readable ], { autoStart: false });
    await expect(itemsOrStuck(union)).resolves.toEqual([ 1, 2 ]);
  });
});
