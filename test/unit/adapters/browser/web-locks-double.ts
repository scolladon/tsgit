/** One request a `lockManager` was asked. */
export interface AskedLock {
  readonly name: string;
  readonly mode: 'shared' | 'exclusive';
}

interface Turns {
  /** Settles with the last exclusive turn of the name. */
  readonly exclusive: Promise<unknown>;
  /** Each settles with one shared turn asked since. */
  readonly shared: ReadonlyArray<Promise<unknown>>;
}

type Run<T> = () => Promise<T>;

const NO_TURNS: Turns = { exclusive: Promise.resolve(), shared: [] };

const settled = (turn: Promise<unknown>): Promise<unknown> => turn.catch(() => undefined);

/**
 * Serves the requests of one name in order, as Web Locks do: shared ones run together, an
 * exclusive one waits for those before it and holds off those after it. A name that starts with
 * `-` is refused, as they refuse it.
 */
export const lockManager = () => {
  const asked: AskedLock[] = [];
  const turnsOf = new Map<string, Turns>();

  const share = <T>(name: string, run: Run<T>): Promise<T> => {
    const { exclusive, shared } = turnsOf.get(name) ?? NO_TURNS;
    const turn = exclusive.then(run);
    turnsOf.set(name, { exclusive, shared: [...shared, settled(turn)] });
    return turn;
  };
  const exclude = <T>(name: string, run: Run<T>): Promise<T> => {
    const { exclusive, shared } = turnsOf.get(name) ?? NO_TURNS;
    const turn = Promise.all([exclusive, ...shared]).then(run);
    turnsOf.set(name, { exclusive: settled(turn), shared: [] });
    return turn;
  };
  const ask = <T>(name: string, mode: AskedLock['mode'], run: Run<T>): Promise<T> => {
    if (name.startsWith('-')) return Promise.reject({ name: 'NotSupportedError' });
    asked.push({ name, mode });
    return mode === 'shared' ? share(name, run) : exclude(name, run);
  };
  const request = <T>(
    name: string,
    ...rest: [Run<T>] | [{ readonly mode?: AskedLock['mode'] }, Run<T>]
  ): Promise<T> =>
    rest.length === 1
      ? ask(name, 'exclusive', rest[0])
      : ask(name, rest[0].mode ?? 'exclusive', rest[1]);

  return { locks: { request }, asked };
};
