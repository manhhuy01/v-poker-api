const { spawnSync } = require('child_process')
const Cryptr = require('cryptr')
const { createTokenCache, createToken, decryptToken } = require('./tokenCache')

const SECRET = process.env.TOKEN_SECRET
const real = new Cryptr(SECRET)

// cryptr giả: đếm số lần decrypt thật, token 'bad*' thì throw như cryptr thật
const fakeCryptr = () => {
  const calls = []
  return {
    calls,
    decrypt: (token) => {
      calls.push(token)
      if (String(token).startsWith('bad')) throw new Error('Unsupported state or unable to authenticate data')
      if (token === 'empty') return ''
      return `user-of-${token}`
    },
  }
}

describe('tokenCache', () => {
  test('giải mã ra đúng userName như cryptr (secret thật)', () => {
    const token = real.encrypt('alice')
    expect(decryptToken(token)).toBe('alice')
    expect(decryptToken(token)).toBe('alice')
  })

  test('createToken tạo token đọc lại được', () => {
    expect(decryptToken(createToken('alice'))).toBe('alice')
  })

  test('không nhận token tạo bằng khoá khác', () => {
    const token = new Cryptr('another-secret-another-secret-1234').encrypt('alice')
    expect(() => decryptToken(token)).toThrow()
  })

  test.each([[undefined], [''], ['short']])('TOKEN_SECRET=%s: dừng ngay lúc khởi động', (value) => {
    const env = { ...process.env, TOKEN_SECRET: value }
    if (value === undefined) delete env.TOKEN_SECRET
    const rs = spawnSync(process.execPath, ['-e', "require('./tokenCache')"], { cwd: __dirname, env, encoding: 'utf8' })
    expect(rs.status).not.toBe(0)
    expect(rs.stderr).toContain('TOKEN_SECRET')
  })

  test('token sai vẫn throw như cũ (secret thật)', () => {
    expect(() => decryptToken('x')).toThrow()
  })

  test('cùng token chỉ giải mã thật 1 lần', () => {
    const cryptr = fakeCryptr()
    const cache = createTokenCache({ cryptr })
    expect(cache.decrypt('t1')).toBe('user-of-t1')
    expect(cache.decrypt('t1')).toBe('user-of-t1')
    expect(cache.decrypt('t1')).toBe('user-of-t1')
    expect(cryptr.calls).toEqual(['t1'])
  })

  test('không cache token sai: lần nào cũng throw và cache không lớn lên', () => {
    const cryptr = fakeCryptr()
    const cache = createTokenCache({ cryptr })
    for (let i = 0; i < 5; i++) expect(() => cache.decrypt('bad')).toThrow()
    expect(cryptr.calls.length).toBe(5)
    expect(cache.size()).toBe(0)
  })

  test('không cache kết quả rỗng', () => {
    const cryptr = fakeCryptr()
    const cache = createTokenCache({ cryptr })
    expect(cache.decrypt('empty')).toBe('')
    expect(cache.decrypt('empty')).toBe('')
    expect(cryptr.calls.length).toBe(2)
    expect(cache.size()).toBe(0)
  })

  test('giới hạn số phần tử, bỏ token ít dùng nhất (LRU)', () => {
    const cryptr = fakeCryptr()
    const cache = createTokenCache({ cryptr, maxEntries: 2 })
    cache.decrypt('a')
    cache.decrypt('b')
    cache.decrypt('a') // a mới dùng -> b là ít dùng nhất
    cache.decrypt('c') // đẩy b ra
    expect(cache.size()).toBe(2)
    cryptr.calls.length = 0
    cache.decrypt('a')
    cache.decrypt('c')
    expect(cryptr.calls).toEqual([])
    cache.decrypt('b')
    expect(cryptr.calls).toEqual(['b'])
    expect(cache.size()).toBe(2)
  })

  test('hết TTL thì giải mã lại', () => {
    const cryptr = fakeCryptr()
    let t = 1000
    const cache = createTokenCache({ cryptr, ttlMs: 100, now: () => t })
    cache.decrypt('a')
    t += 99
    cache.decrypt('a')
    expect(cryptr.calls.length).toBe(1)
    t += 2
    cache.decrypt('a')
    expect(cryptr.calls.length).toBe(2)
  })

  test('token rác ồ ạt không đẩy token thật ra khỏi cache', () => {
    const cryptr = fakeCryptr()
    const cache = createTokenCache({ cryptr, maxEntries: 2 })
    cache.decrypt('good')
    for (let i = 0; i < 100; i++) expect(() => cache.decrypt(`bad${i}`)).toThrow()
    cryptr.calls.length = 0
    expect(cache.decrypt('good')).toBe('user-of-good')
    expect(cryptr.calls).toEqual([])
  })
})

describe('auth.decryptToken dùng cache', () => {
  const auth = require('./auth')
  const run = (req) => new Promise((resolve) => auth.decryptToken(req, {}, () => resolve(req)))

  test('token hợp lệ trong header -> req.user', async () => {
    const token = real.encrypt('bob')
    const req = await run({ cookies: {}, query: {}, headers: { token } })
    expect(req.user).toEqual({ userName: 'bob' })
  })

  test('token sai -> không có req.user, không throw', async () => {
    const req = await run({ cookies: {}, query: {}, headers: { token: 'x' } })
    expect(req.user).toBeUndefined()
  })

  test('không có token -> next, không có req.user', async () => {
    const req = await run({ cookies: {}, query: {}, headers: {} })
    expect(req.user).toBeUndefined()
  })
})
