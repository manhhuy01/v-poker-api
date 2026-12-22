// Express 4 không bắt lỗi của handler async: promise bị reject sẽ làm dừng cả process.
// Bọc lại để lỗi chỉ trả 500 cho đúng request đó.
const asyncHandler = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next)
  } catch (err) {
    console.error(`${req.method} ${req.path} lỗi:`, err)
    if (!res.headersSent) res.status(500).send({ error: 'Internal server error' })
  }
}

module.exports = asyncHandler
