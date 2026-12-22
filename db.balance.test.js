const mockQuery = jest.fn();
// mockConnect = pool.connect() (mượn kết nối), mockEnd = client.release() (trả về pool)
const mockConnect = jest.fn();
const mockEnd = jest.fn();

jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    connect: async () => {
      await mockConnect();
      return { query: mockQuery, release: mockEnd, on: jest.fn(), removeListener: jest.fn() };
    },
  })),
}));

const db = require('./db');

const setupAccount = (balance) => {
  mockQuery.mockImplementation(async (sql) => {
    if (/^SELECT id, balance FROM accounts/.test(sql)) {
      return { rows: [{ id: 7, balance }] };
    }
    return { rows: [] };
  });
};

const insertCall = () => mockQuery.mock.calls.find(([sql]) => /INSERT INTO transaction_log/.test(sql));
const sqls = () => mockQuery.mock.calls.map(([sql]) => sql);

describe('db.setBalanceWithLog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue();
    mockEnd.mockResolvedValue();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => console.log.mockRestore());

  test('runs select FOR UPDATE, update, insert inside BEGIN/COMMIT', async () => {
    setupAccount('10');
    const rs = await db.setBalanceWithLog({ userName: 'viet', balance: 30 });
    expect(rs.error).toBeNull();
    const q = sqls();
    expect(q[0]).toBe('BEGIN');
    expect(q[1]).toMatch(/FOR UPDATE/);
    expect(q[2]).toMatch(/UPDATE accounts SET balance/);
    expect(mockQuery.mock.calls[2][1]).toEqual([30, 7]);
    expect(q[3]).toMatch(/INSERT INTO transaction_log/);
    expect(q[4]).toBe('COMMIT');
    expect(mockEnd).toHaveBeenCalled();
  });

  test('amount is computed from DB balance, not caller state', async () => {
    setupAccount('50');
    const rs = await db.setBalanceWithLog({ userName: 'viet', balance: 20 });
    expect(insertCall()[1]).toEqual([7, 30, 'withdraw', 20]);
    expect(rs.data).toMatchObject({ oldBalance: 50, amount: 30, type: 'withdraw' });
  });

  test('deposit when new balance is higher than DB balance', async () => {
    setupAccount('0');
    await db.setBalanceWithLog({ userName: 'viet', balance: 20 });
    expect(insertCall()[1]).toEqual([7, 20, 'deposit', 20]);
  });

  test('same value logs a set row with amount 0', async () => {
    setupAccount('20');
    await db.setBalanceWithLog({ userName: 'viet', balance: 20 });
    expect(insertCall()[1]).toEqual([7, 0, 'set', 20]);
  });

  test('0 -> 0 keeps logging withdraw 0 (period start marker)', async () => {
    setupAccount('0');
    await db.setBalanceWithLog({ userName: 'viet', balance: 0 });
    expect(insertCall()[1]).toEqual([7, 0, 'withdraw', 0]);
  });

  test('mid-hand: amount uses DB balance adjusted by in-hand offset', async () => {
    // đầu ván 20 (DB 20), all-in -> bộ nhớ 0, offset = 0 - 20 = -20; dealer set 20
    setupAccount('20');
    const rs = await db.setBalanceWithLog({ userName: 'daodaobao', balance: 20, inHandOffset: -20 });
    expect(rs.error).toBeNull();
    const update = mockQuery.mock.calls.find(([sql]) => /UPDATE accounts SET balance/.test(sql));
    expect(update[1]).toEqual([40, 7]);
    expect(insertCall()[1]).toEqual([7, 20, 'deposit', 40]);
  });

  test('mid-hand: no real change logs set 0 without touching DB value', async () => {
    setupAccount('20');
    await db.setBalanceWithLog({ userName: 'daodaobao', balance: 0, inHandOffset: -20 });
    expect(insertCall()[1]).toEqual([7, 0, 'set', 20]);
  });

  test('rolls back and returns error when insert fails', async () => {
    mockQuery.mockImplementation(async (sql) => {
      if (/^SELECT id, balance FROM accounts/.test(sql)) return { rows: [{ id: 7, balance: '10' }] };
      if (/INSERT INTO transaction_log/.test(sql)) throw Object.assign(new Error('boom'), { code: '23514' });
      return { rows: [] };
    });
    const rs = await db.setBalanceWithLog({ userName: 'viet', balance: 30 });
    expect(rs.error).toBeInstanceOf(Error);
    expect(sqls()).toContain('ROLLBACK');
    expect(sqls()).not.toContain('COMMIT');
    expect(mockEnd).toHaveBeenCalled();
  });

  test('returns error when connect fails (not thrown)', async () => {
    mockConnect.mockRejectedValue(new Error('no db'));
    const rs = await db.setBalanceWithLog({ userName: 'viet', balance: 30 });
    expect(rs.error).toBeInstanceOf(Error);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('returns error and rolls back when user does not exist', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const rs = await db.setBalanceWithLog({ userName: 'ghost', balance: 30 });
    expect(rs.error).toBeInstanceOf(Error);
    expect(sqls()).toContain('ROLLBACK');
    expect(insertCall()).toBeUndefined();
  });
});

describe('db.resetBalanceAllPlayers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue();
    mockEnd.mockResolvedValue();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  test('logs the old balance, not the RETURNING value of the update', async () => {
    const rs = await db.resetBalanceAllPlayers();
    expect(rs.error).toBeNull();
    expect(sqls()).toEqual(['BEGIN', db.RESET_BALANCE_ALL_PLAYERS_SQL, 'COMMIT']);
    const sql = mockQuery.mock.calls[1][0];
    expect(sql).toBe(db.RESET_BALANCE_ALL_PLAYERS_SQL);
    expect(sql).toMatch(/SELECT id, balance FROM accounts FOR UPDATE/);
    expect(sql).toMatch(/RETURNING a\.id, COALESCE\(old\.balance, 0\) AS old_balance/);
    expect(sql).not.toMatch(/RETURNING id, balance as old_balance/i);
  });

  test('returns error instead of throwing when query fails', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    mockQuery.mockRejectedValue(new Error('boom'));
    const rs = await db.resetBalanceAllPlayers();
    expect(rs.error).toBeInstanceOf(Error);
    console.log.mockRestore();
  });
});

describe('db pool', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => console.log.mockRestore());

  test('SQL error: connection is returned to the pool for reuse', async () => {
    const err = Object.assign(new Error('dup'), { code: '23505' });
    mockQuery.mockRejectedValue(err);
    await db.logTransaction({ userId: 1, amount: 1, type: 'deposit', balanceAfter: 1 });
    expect(mockEnd).toHaveBeenCalledTimes(1);
    expect(mockEnd.mock.calls[0][0]).toBeUndefined();
  });

  test('connection-level error: connection is destroyed, not reused', async () => {
    const err = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    mockQuery.mockRejectedValue(err);
    await db.logTransaction({ userId: 1, amount: 1, type: 'deposit', balanceAfter: 1 });
    expect(mockEnd).toHaveBeenCalledWith(true);
  });

  test('success: connection released normally', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await db.logTransaction({ userId: 1, amount: 1, type: 'deposit', balanceAfter: 1 });
    expect(mockEnd).toHaveBeenCalledTimes(1);
    expect(mockEnd.mock.calls[0][0]).toBeUndefined();
  });
});
