// Xử lý action của người chơi (FOLD/CHECK/CALL/BET/SHOW), dùng chung cho REST
// (POST /player/action) và socket (event 'playerAction').
//
// Client mới gửi kèm 2 giá trị (client cũ không gửi thì chạy y như trước):
// - actionId: id của MỘT lần bấm. Gửi lại cùng id (retry, hoặc chuyển socket -> REST khi
//   không rõ server đã nhận chưa) thì trả lại đúng kết quả cũ, không thực hiện lần hai.
// - turnId: lượt mà người chơi nhìn thấy lúc bấm (data.table.turnId). Khác lượt hiện tại
//   thì từ chối, nên action đến trễ không bao giờ áp vào lượt sau.
const game = require('./game')

const MAX_REMEMBERED = 500;
const MAX_ID_LENGTH = 64;
const STALE_TURN_ERROR = 'Lượt này đã qua, thao tác không được áp dụng';

const remembered = new Map(); // `${userName}|${actionId}` -> { status, body }

const isValidId = (id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH;

const execute = ({ userName, type, betBalance, isAllIn, turnId }) => {
  if (turnId && turnId !== game.getData().table.turnId) {
    return { status: 400, body: { error: STALE_TURN_ERROR }, broadcast: false, notify: false };
  }
  try {
    const rs = game.playerAction({ userName, type, betBalance, isAllIn });
    return rs.error
      ? { status: 400, body: { error: rs.error }, broadcast: true, notify: false }
      : { status: 200, body: {}, broadcast: true, notify: true };
  } catch (err) {
    console.error('playerAction lỗi', err);
    return { status: 500, body: { error: 'Internal server error' }, broadcast: true, notify: false };
  }
}

// userName phải lấy từ token/kết nối đã xác thực. Chỉ đọc các field cho phép từ payload.
// Trả { status, body, broadcast, notify, type, userName }; chạy đồng bộ nên hai lần gửi
// cùng actionId không thể chen vào giữa nhau.
const runPlayerAction = ({ userName, payload }) => {
  const { type, betBalance, isAllIn, actionId, turnId } = payload && typeof payload === 'object' ? payload : {};
  if (!userName) {
    return { status: 401, body: { error: 'Unauthorized' }, broadcast: false, notify: false };
  }
  const key = isValidId(actionId) ? `${userName}|${actionId}` : null;
  if (key && remembered.has(key)) {
    return { ...remembered.get(key), broadcast: false, notify: false, duplicate: true };
  }
  const rs = execute({ userName, type, betBalance, isAllIn, turnId });
  if (key) {
    remembered.set(key, { status: rs.status, body: rs.body });
    if (remembered.size > MAX_REMEMBERED) {
      remembered.delete(remembered.keys().next().value);
    }
  }
  return { ...rs, type, userName };
}

module.exports = { runPlayerAction, STALE_TURN_ERROR }
