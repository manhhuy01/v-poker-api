// Cache kết quả giải mã token, dùng chung cho auth.js (REST) và socket.js.
//
// Vì sao: cryptr 6 chạy pbkdf2Sync(100000 vòng, sha512) ở MỖI lần decrypt. Trên Render
// mỗi lần tốn ~0,45-0,5s CPU và chặn đồng bộ cả event loop (không emit socket cho ai được),
// mà cùng một token được giải mã lại ở mọi request. Kết quả decrypt của một token không
// bao giờ đổi (cùng secret), nên cache lại là an toàn.
//
// - Chỉ cache khi giải mã THÀNH CÔNG và ra chuỗi khác rỗng. Token sai vẫn throw như cũ
//   và không chiếm chỗ trong cache (gửi ồ ạt token rác không đẩy được token thật ra).
// - Giới hạn số phần tử (LRU theo thứ tự chèn của Map) + TTL để bộ nhớ luôn có trần.
const Cryptr = require('cryptr');

// Bắt buộc đặt qua env, không có mặc định: thiếu thì server dừng ngay lúc khởi động.
const MIN_SECRET_LENGTH = 32;
const SECRET = process.env.TOKEN_SECRET;
if (!SECRET || SECRET.length < MIN_SECRET_LENGTH) {
  throw new Error(`Thiếu biến môi trường TOKEN_SECRET (tối thiểu ${MIN_SECRET_LENGTH} ký tự), xem README.md`);
}

const tokenCryptr = new Cryptr(SECRET);
const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 giờ

const createTokenCache = ({
  cryptr = tokenCryptr,
  maxEntries = DEFAULT_MAX_ENTRIES,
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now,
} = {}) => {
  const cache = new Map(); // token -> { value, expiresAt }

  const decrypt = (token) => {
    const hit = cache.get(token);
    if (hit) {
      cache.delete(token);
      if (hit.expiresAt > now()) {
        cache.set(token, hit); // đưa lên cuối = mới dùng gần nhất
        return hit.value;
      }
    }

    // Lỗi (token sai/hỏng) ném ra y như gọi cryptr.decrypt trực tiếp.
    const value = cryptr.decrypt(token);
    if (typeof value === 'string' && value) {
      cache.set(token, { value, expiresAt: now() + ttlMs });
      while (cache.size > maxEntries) {
        cache.delete(cache.keys().next().value); // bỏ phần tử ít dùng nhất
      }
    }
    return value;
  };

  return {
    decrypt,
    size: () => cache.size,
    clear: () => cache.clear(),
  };
};

const defaultCache = createTokenCache();

const createToken = (userName) => tokenCryptr.encrypt(userName);

module.exports = {
  createTokenCache,
  createToken,
  decryptToken: defaultCache.decrypt,
  defaultCache,
};
