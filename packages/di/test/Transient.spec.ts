import { beforeEach, describe, expect, it } from 'vitest';
import { Container, Inject, InjectOptional } from '../src';

let created: number = 0;

class Connection {
  public readonly id: number = ++created;
}

class Users {
  @Inject(Connection)
  public connection!: Connection;
}

class Orders {
  @Inject(Connection)
  public connection!: Connection;
}

class Two {
  @Inject(Connection)
  public first!: Connection;

  @Inject(Connection)
  public second!: Connection;
}

class Pool {
  @Inject(Connection)
  public connection!: Connection;
}

class Reports {
  @Inject(Pool)
  public pool!: Pool;
}

class Lazy {
  @InjectOptional(Connection)
  public connection!: Connection | null;
}

describe('[Framework][IOC] Transient services', () => {
  let container: Container;

  beforeEach(() => {
    container = new Container();
    container.bindTransient(Connection);
    created = 0;
  });

  it('creates an injected transient service once', () => {
    container.bind(Users);

    const users = container.get(Users);

    expect(created).toBe(1);
    expect(users.connection.id).toBe(1);
    expect(users.connection).toBe(users.connection);
  });

  it('gives every service an instance of its own', () => {
    container.bind(Users);
    container.bind(Orders);

    const users = container.get(Users);
    const orders = container.get(Orders);

    expect(created).toBe(2);
    expect(users.connection).not.toBe(orders.connection);
  });

  it('gives two properties of one service an instance each', () => {
    container.bind(Two);

    const two = container.get(Two);

    expect(created).toBe(2);
    expect(two.first).not.toBe(two.second);
  });

  it('creates it once for a singleton that is itself injected', () => {
    container.bind(Pool);
    container.bind(Reports);

    const reports = container.get(Reports);

    expect(created).toBe(1);
    expect(reports.pool.connection.id).toBe(1);
    expect(container.get(Pool)).toBe(reports.pool);
    expect(created).toBe(1);
  });

  it('creates it once for a transient service that is itself injected', () => {
    container.bindTransient(Pool);
    container.bind(Reports);

    const reports = container.get(Reports);

    expect(created).toBe(1);
    expect(reports.pool.connection.id).toBe(1);
  });

  it('creates an optional one no sooner than it is read', () => {
    container.bind(Lazy);

    const lazy = container.get(Lazy);

    expect(created).toBe(0);
    expect(lazy.connection).toBeInstanceOf(Connection);
    expect(created).toBe(1);
  });
});
