const tokenCache = require('./tokenCache')
const db = require('./db')

// Cùng luật với form đăng ký ở frontend. Chỉ áp khi tạo tài khoản mới, không áp khi đăng
// nhập để tài khoản cũ vẫn vào được.
const USER_NAME_PATTERN = /^[0-9a-z,]{1,32}$/

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0

const login = async (req, res) => {
  const { userName, password } = req.body;
  if (!isNonEmptyString(userName) || !isNonEmptyString(password)) {
    res.status(400)
    return res.send('err')
  }
  let { error, data } = await db.getUser({ userName, password });
  if (error) {
    res.status(404);
    return res.send({ error })
  } else {
    return res.send({ 
      token: tokenCache.createToken(data.userName),
    })
  }
}

const register = async (req, res) => {
  // validate
  const { userName, password } = req.body;
  if (!isNonEmptyString(userName) || !isNonEmptyString(password)) {
    res.status(400)
    return res.send('err')
  }
  
  if (!USER_NAME_PATTERN.test(userName)) {
    res.status(400)
    return res.send({ error: 'Tên đăng nhập chỉ gồm chữ thường không dấu và số, tối đa 32 ký tự' })
  }

  let result = await db.createUser({ userName, password });
  if (result.error) {
    res.status(400)
    switch (result.error.code) {
      case '23505':
        return res.send(JSON.stringify({ error: 'Username đã tồn tại' }))
      default:
        return res.send(JSON.stringify({ error: 'lỗi qq gì rồi ' }))
    }
  } else {
    return res.send({ token: tokenCache.createToken(userName) })
  }
}

const decryptToken = async (req, res, next) => {
  // validate
  let token;
  token = req.cookies.token;
  if (!token) {
    token = req.query.token;
  }
  if(!token){
    token = req.headers.token
  }
  if (!token) return next()
  
  try {
    let userStr = tokenCache.decryptToken(token);
    if (userStr) {
      req.user = {
        userName: userStr,
      }
    }
    next()
  } catch(err){
    console.log(err)
    next()
  }
  // console.log(token, encryptor.decrypt(token))
 

}

// Dùng sau decryptToken cho route bắt buộc đăng nhập.
const requireUser = (req, res, next) => {
  if (!req.user) return res.sendStatus(401)
  next()
}

const getInfo = async (req, res) => {
  const { user } = req;
  if (!user) {
    res.status(400);
    return res.send({ error: 'không tìm thấy' })
  } else {
    const { error, data } = await db.getAccountByUserName({ userName: user.userName });
    if (error) {
      res.status(500);
      return res.send({ error: 'Internal Server Error' });
    }
    if (!data) {
      res.status(404);
      return res.send({ error: 'không tìm thấy' });
    }
    return res.send({ userName: data.username, id: data.id })
  }
}

module.exports = {
  login,
  register,
  decryptToken,
  requireUser,
  getInfo
}
