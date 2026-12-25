const utils = require('./utils')
const db = require('./db')
const ranking = require('./ranking')
const { getPositionNames } = require('./positions')

const initCards = [
  '2s', '3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', 'Js', 'Qs', 'Ks', 'As',
  '2h', '3h', '4h', '5h', '6h', '7h', '8h', '9h', '10h', 'Jh', 'Qh', 'Kh', 'Ah',
  '2d', '3d', '4d', '5d', '6d', '7d', '8d', '9d', '10d', 'Jd', 'Qd', 'Kd', 'Ad',
  '2c', '3c', '4c', '5c', '6c', '7c', '8c', '9c', '10c', 'Jc', 'Qc', 'Kc', 'Ac',
]

const initTable = {
  start: false,
  preFlop: '',
  flop: '',
  turn: '',
  river: '',
  finish: false,
  firstActionPlayer: undefined,
  pot: [{
    users: [],
    balance: 0,
    isHavePlayerAllIn: false,
  }],
  currentBet: 0,
  isShowDown: false,
  showDownAt: undefined,
  actions: [],
}

// Hẹn giờ lượt chơi (turn timer): mặc định bật, setting 60 giây/lượt.
const DEFAULT_TURN_TIMEOUT_SEC = 60;
const MIN_TURN_TIMEOUT_SEC = 5;
const MAX_TURN_TIMEOUT_SEC = 300;
// Số giây cộng thêm vào setting theo vòng (vòng sau cần nghĩ lâu hơn). Tính so với setting,
// không cộng dồn qua các vòng: setting 60 -> 65 / 70 / 75 / 80.
const STREET_EXTRA_SEC = {
  preFlop: 5,
  flop: 10,
  turn: 15,
  river: 20,
};

let data = {
  setting: {
    smallBlind: 1,
    // dealerAlsoPlayer: true,
    turnTimerEnabled: true,
    turnTimeoutSec: DEFAULT_TURN_TIMEOUT_SEC,
  },
  dealer: undefined,
  players: [
    // userName
    // accBalance
  ],
  position: {
    1: {},
    2: {},
    3: {},
    4: {},
    5: {},
    6: {},
    7: {},
    8: {},
    9: {},
  },
  table: JSON.parse(JSON.stringify(initTable)),
  cards: JSON.parse(JSON.stringify(initCards)),
}


const POSITION = {
  user: undefined,
  betBalance: 0,
  isFold: false,
  namePos: '',
  cards: [],
  isThinking: false,
  isPlaying: false,
  winBalance: 0,
  showCard: false,
  action: '',
}

// ===== Ghi số dư xuống DB =====
// Mọi thao tác đọc/ghi số dư chạy lần lượt trong một hàng đợi, và bộ nhớ chỉ đổi sau khi DB
// đã commit. Nhờ vậy lần ghi của ván trước không thể đè lên lần reset số dư bấm sau đó, và
// DB lỗi thì bàn giữ nguyên để bấm lại.
const SAVE_ERROR = 'Chưa lưu được vào DB, dữ liệu giữ nguyên, vui lòng thử lại';
let balanceQueue = Promise.resolve();
// Lần ghi bị mất kết nối đúng lúc COMMIT mà chưa hỏi lại được DB: { txid, apply }.
let unknownCommit = null;

const settleUnknownCommit = async () => {
  if (!unknownCommit) return {};
  const { txid, apply } = unknownCommit;
  const { data: status } = await db.getTransactionStatus({ txid });
  if (status !== 'committed' && status !== 'aborted') {
    return { error: SAVE_ERROR, status: 503 };
  }
  unknownCommit = null;
  if (status === 'committed') apply();
  return {};
};

const runExclusive = (fn) => {
  const result = balanceQueue.then(async () => {
    const settled = await settleUnknownCommit();
    return settled.error ? settled : fn();
  });
  balanceQueue = result.catch(() => {});
  return result;
};

// write() ghi DB; apply() đổi bộ nhớ, chỉ chạy khi DB đã commit.
const saveThenApply = async (write, apply) => {
  const rs = await write();
  if (rs?.error) {
    if (rs.unknownTxid) unknownCommit = { txid: rs.unknownTxid, apply };
    return { error: SAVE_ERROR, status: 500 };
  }
  apply();
  return {};
};

// Lưu kết quả ván. Bảng hạng tính lại sau lần ghi (kể cả khi chưa rõ DB đã ghi hay chưa) và sau
// khi xác nhận được là đã ghi.
const saveHand = (hand, apply) => saveThenApply(
  async () => {
    const rs = await db.saveHandResult(hand);
    ranking.invalidate();
    return rs;
  },
  () => {
    ranking.invalidate();
    apply();
  }
);

const setData = (d) => {
  clearTurnTimer();
  data = d;
};
const getData = () => data;

// ===== Turn timer =====
// Cấu hình timer được chốt vào data.table.turnTimeoutSec lúc bắt đầu ván (0 = tắt),
// đổi setting giữa ván không ảnh hưởng ván đang chơi. Thời gian thực tế của một lượt =
// turnTimeoutSec + STREET_EXTRA_SEC của vòng hiện tại (được phép vượt MAX_TURN_TIMEOUT_SEC,
// vì mức đó chỉ giới hạn setting).
// Mỗi lần tới lượt một người, data.table.turnTimer = { seq, position, userName,
// startedAt, deadline, timeoutSec } được gửi cho client qua state, timeoutSec là tổng số giây
// thực tế của lượt (đã cộng thêm theo vòng). seq tăng dần qua mọi
// lượt nên timer cũ (seq khác) bắn trễ sẽ không action nhầm lượt mới.
let turnSeq = 0;
// data.table.turnId: mã của "lượt" đang chờ, đổi mỗi khi tới lượt người khác và khi hết ván
// (kể cả lúc tắt timer). Client gửi kèm action để server bỏ action của lượt đã qua.
// Có tiền tố theo process để mã cũ không trùng lại sau khi server restart.
const TURN_ID_PREFIX = Date.now().toString(36);
let turnIdCounter = 0;
const nextTurnId = () => `${TURN_ID_PREFIX}-${++turnIdCounter}`;
let turnTimeoutHandle = null;
let onAutoAction = null;

const setOnAutoAction = (fn) => { onAutoAction = fn; };

const getHandTurnTimeoutSec = (setting = {}) => {
  if (setting.turnTimerEnabled === false) return 0;
  const sec = Math.round(+setting.turnTimeoutSec);
  if (!sec || Number.isNaN(sec)) return DEFAULT_TURN_TIMEOUT_SEC;
  return Math.min(MAX_TURN_TIMEOUT_SEC, Math.max(MIN_TURN_TIMEOUT_SEC, sec));
};

const getCurrentStreet = () => {
  if (data.table.river) return 'river';
  if (data.table.turn) return 'turn';
  if (data.table.flop) return 'flop';
  return 'preFlop';
};

// Tổng số giây cho một lượt ở vòng hiện tại, 0 = timer tắt.
const getTurnTotalSec = () => {
  const baseSec = +data.table.turnTimeoutSec || 0;
  return baseSec ? baseSec + STREET_EXTRA_SEC[getCurrentStreet()] : 0;
};

const clearTurnTimer = () => {
  if (turnTimeoutHandle) {
    clearTimeout(turnTimeoutHandle);
    turnTimeoutHandle = null;
  }
  if (data?.table) {
    data.table.turnTimer = undefined;
  }
};

// Chọn action tự động khi hết giờ: phải bỏ thêm tiền mới theo được -> FOLD, không thì CHECK.
const getAutoActionType = (position) => {
  const pos = data.position[position];
  return (+pos.betBalance || 0) < (+data.table.currentBet || 0) ? 'FOLD' : 'CHECK';
};

// Gọi mỗi khi có người được set isThinking = true (tới lượt).
const startTurn = (position, now = Date.now()) => {
  clearTurnTimer();
  data.table.turnId = nextTurnId();
  const timeoutSec = getTurnTotalSec();
  const userName = data.position[position]?.user?.userName;
  if (!timeoutSec || !userName) return;
  const seq = ++turnSeq;
  data.table.turnTimer = {
    seq,
    position: +position,
    userName,
    startedAt: now,
    deadline: now + timeoutSec * 1000,
    timeoutSec,
  };
  turnTimeoutHandle = setTimeout(() => handleTurnTimeout(seq), timeoutSec * 1000);
  // không giữ process (jest, tắt server) chỉ vì timer lượt chơi
  if (turnTimeoutHandle && typeof turnTimeoutHandle.unref === 'function') {
    turnTimeoutHandle.unref();
  }
};

const setThinking = (position) => {
  data.position[position].isThinking = true;
  startTurn(position);
};

// Hết giờ: chỉ action nếu timer vẫn đúng là lượt hiện tại (seq, ghế, người, còn đang nghĩ).
const handleTurnTimeout = (seq) => {
  const timer = data?.table?.turnTimer;
  if (!timer || timer.seq !== seq) return { skipped: true };
  turnTimeoutHandle = null;
  const pos = data.position[timer.position];
  if (
    !data.table.start || data.table.finish ||
    !pos?.isThinking || pos.user?.userName !== timer.userName
  ) {
    data.table.turnTimer = undefined;
    return { skipped: true };
  }
  const type = getAutoActionType(timer.position);
  let rs = playerAction({ userName: timer.userName, type, isAuto: true });
  if (rs.error && type === 'FOLD') {
    // vd all-in không fold được: thử check cho khỏi treo bàn
    rs = playerAction({ userName: timer.userName, type: 'CHECK', isAuto: true });
  }
  if (rs.error) {
    console.log('turn timer: auto action lỗi', timer.userName, type, rs.error);
    if (data.table.turnTimer?.seq === seq) data.table.turnTimer = undefined;
  }
  if (onAutoAction) {
    try {
      onAutoAction({ userName: timer.userName, type, result: rs });
    } catch (err) {
      console.log('turn timer: onAutoAction lỗi', err);
    }
  }
  return { type, result: rs };
};

const authDealer = (req, res, next) => {
  if (data.dealer && req?.user?.userName === data.dealer) {
    req.user.isDealer = true;
    return next();
  }
  next();
}

const setDealer = (userName) => {
  if (!data.players.length) {
    console.log('game.setDealer: không có players')
    return
  }
  if (!data.dealer && userName) {
    data.dealer = userName;
    return;
  }
  if (!data.dealer) {
    data.dealer = data.players[0].userName;
    return;
  }
}

const removeDealer = () => {
  data.dealer = undefined;
}

const addPlayer = ({ userName, userId, balance }) => {
  if (!userName) {
    console.log('game.addPlayer: userName error')
    return;
  }
  if (!data.players.map(x => x.userName).includes(userName)) {
    data.players.push({
      userName,
      userId,
      accBalance: balance || 0,
    });
  }
  setDealer(userName);
}

// Người vừa kết nối: đọc số dư từ DB rồi thêm vào phòng. Nằm trong hàng đợi để không đọc
// trúng số dư cũ khi một lần ghi khác chưa xong. DB lỗi thì không thêm: thêm với số dư 0 sẽ
// ghi đè số dư thật ở lần lưu sau.
const loadPlayer = async ({ userName }) => {
  const isLoaded = () => data.players.some(x => x.userName === userName);
  if (isLoaded()) {
    addPlayer({ userName });
    return {};
  }
  return runExclusive(async () => {
    const info = isLoaded() ? {} : await db.getInfoAccount({ userName });
    if (info.error) {
      return { error: info.error, notFound: info.data === null };
    }
    addPlayer({ userName, userId: info.data?.id, balance: info.data?.balance });
    return {};
  });
}

const getRoomInfo = ({ userName, showDownAt }) => {
  let newData = JSON.parse(JSON.stringify(data));
  delete newData.cards
  // giờ server lúc gửi, client dùng để bù lệch đồng hồ khi tính % thời gian còn lại
  newData.serverNow = Date.now()
  // showDownAt là mốc bắt đầu show bài: các frame 'flop' | 'turn' | 'river'
  // chỉ lật dần bài chung, riêng frame 'space' mới lật đủ toàn bộ board.
  const isFullBoardRevealed = showDownAt === 'space'
  Object.keys(data.position).forEach((pos) => {
    if (newData.position[pos].user) {
      let player = data.players.find(x => x.userName === newData.position[pos].user.userName);
      if (player) {
        newData.position[pos].user.accBalance = player.accBalance
      }

      if (!newData.position[pos].showCard && newData.position[pos].user.userName !== userName && (!newData.table.isShowDown || newData.position[pos].isFold)) {
        newData.position[pos] = {
          ...newData.position[pos],
          cards: newData.position[pos].cards.length ? ['u', 'u'] : [],
        }
        delete newData.position[pos].resultCard
      }
      if (showDownAt) {
        delete newData.position[pos].winBalance
        // cho biết ai thắng nên cũng chờ tới frame cuối như winBalance
        delete newData.position[pos].isBestHand

        // resultCard (kèm analyticCards) được tính với board cuối cùng nên
        // chỉ được lộ khi đã lật đủ bài, tránh lộ turn/river ngay frame đầu.
        if (!isFullBoardRevealed) {
          delete newData.position[pos].resultCard
        }
      }
    }
  })

  if (showDownAt) {
    switch (showDownAt) {
      case 'flop':
        delete newData.table.flop;
        delete newData.table.turn;
        delete newData.table.river;
        break;
      case 'turn':
        delete newData.table.turn;
        delete newData.table.river;
        break;
      case 'river':
        delete newData.table.river;
        break;
      case 'space':
        break;
      default:
        break;
    }
  }

  return newData;
}

const updateCurrentResultCards = () => {
  const roundCards = [
    ...((data.table.flop && Array.isArray(data.table.flop)) ? data.table.flop : []),
    ...(data.table.turn ? [data.table.turn] : []),
    ...(data.table.river ? [data.table.river] : []),
  ]

  Object.keys(data.position).forEach((p) => {
    if (data.position[p].cards?.length) {
      data.position[p].resultCard = utils.getHighestCards([...roundCards, ...data.position[p].cards]);
    }
  })
}

const updateSetting = ({ smallBlind, turnTimerEnabled, turnTimeoutSec }) => {
  data.setting.smallBlind = smallBlind;
  // data.setting.dealerAlsoPlayer = !!dealerAlsoPlayer
  if (turnTimerEnabled !== undefined) {
    data.setting.turnTimerEnabled = !!turnTimerEnabled;
  }
  if (turnTimeoutSec !== undefined && !Number.isNaN(Math.round(+turnTimeoutSec)) && +turnTimeoutSec > 0) {
    data.setting.turnTimeoutSec = Math.min(MAX_TURN_TIMEOUT_SEC, Math.max(MIN_TURN_TIMEOUT_SEC, Math.round(+turnTimeoutSec)));
  }
}

const updateProfile = ({ userName, accBalance }) => runExclusive(async () => {
  let player = data.players.find(x => x.userName === userName)
  if (!player) {
    console.log('update profile err no player')
    return { error: 'Không tìm thấy người chơi', status: 404 };
  }
  const newBalance = +accBalance;
  // Đang chơi trong ván (đã start, chưa reset): DB vẫn giữ số dư đầu ván, tiền cược chỉ được
  // ghi xuống DB ở reset(). Phải truyền phần chênh trong ván để DB tính đúng amount.
  // Người ngồi chờ ván sau (isPlaying = false) không có phần chênh này.
  const isInHand = !!data.table.start &&
    Object.values(data.position).some(x => x?.user?.userName === userName && x.isPlaying);
  const inHandOffset = isInHand ? (player.accBalance || 0) - player.startBalance : 0;
  // delta chốt trước khi await để bộ nhớ dịch đúng bằng phần DB đã ghi.
  const delta = newBalance - (player.accBalance || 0);
  // Update balance + ghi transaction_log trong 1 DB transaction; amount/type tính từ
  // balance trong DB.
  return saveThenApply(
    () => db.setBalanceWithLog({ userName, balance: newBalance, inHandOffset }),
    () => {
      // Nạp/rút giữa ván: dời startBalance theo cùng delta (= số dư DB mới) để reset() vẫn
      // log win/lose của ván đúng và thu hồi ván (undo) trả về đúng số dư đã nạp/rút.
      if (isInHand) {
        player.startBalance += delta;
      }
      player.accBalance = (player.accBalance || 0) + delta;
    }
  );
});

const getAllPlayers = () => data.players;

const joinTable = ({ userName, position }) => runExclusive(async () => {
  let player = data.players.find(x => x.userName === userName)
  if (!player) return { error: 'Không tìm thấy người chơi' };
  if (data.position[position].user) {
    return { error: 'Chỗ này có người rồi' }
  }
  // nếu chỗ khác có chính user này thì tự remove ra 
  let result = {};
  if (Object.values(data.position).some(x => x.user?.userName === userName)) {
    result = await leaveSeat({ userName })
  }
  if (result.error) {
    return result;
  }
  if (!data.position[position]?.user) {
    data.position[+position] = {
      ...POSITION,
      user: player,
    }
  }
  if (Object.values(data.position).map(x => !!x.user).filter(Boolean).length === 1) {
    setDealerPosition({ userName })
  }
  if (canUpdatePositionNames()) {
    updatePositionNames();
  }
  return {}
})

const findNextOccupiedPosition = ({ position }) => {
  const totalPosition = Object.keys(data.position).length;
  let curPosition = +position;
  for (let i = 0; i < totalPosition; i++) {
    curPosition = curPosition >= totalPosition ? 1 : curPosition + 1;
    if (data.position[curPosition]?.user) {
      return curPosition;
    }
  }
  return undefined;
}

const removeFromTable = ({ userName }) => runExclusive(() => leaveSeat({ userName }));

// Chỉ gọi bên trong runExclusive.
const leaveSeat = async ({ userName }) => {
  let position = Object.keys(data.position).find(x => data.position[x]?.user?.userName === userName);
  if (!position) return { error: 'Không tim thấy ng này trên bàn' }

  const playerPosition = data.position[position]
  const isHandInProgress = !!(data.table.start && !data.table.finish);

  // Đang trong ván thì chỉ được rời bàn khi đã fold: người chưa fold vẫn còn
  // lượt action, xoá ghế giữa ván sẽ làm hỏng lượt chơi của cả bàn.
  if (isHandInProgress && playerPosition.isPlaying && !playerPosition.isFold) {
    return { error: 'Đang trong ván bài, chỉ được rời bàn sau khi đã fold' }
  }

  // reset() chỉ cập nhật DB cho những ghế còn trên bàn, nên người rời bàn giữa ván phải
  // lưu số dư + log game ngay tại đây.
  if (playerPosition.isPlaying && data.table.start) {
    const { user } = playerPosition
    // Đã fold thì tiền đã cược thuộc về pot; ván xong mà chưa reset thì nhận lại tiền chưa
    // được gom và tiền thắng.
    const balance = user.accBalance + (playerPosition.winBalance || 0) +
      (playerPosition.isFold ? 0 : (playerPosition.betBalance || 0));
    return saveHand(
      { players: [{ userName, startBalance: user.startBalance, balance, isPlaying: true }] },
      () => {
        // betBalance đọc lại lúc này: ván có thể đã gom pot trong lúc chờ DB.
        const currentPot = data.table.pot[data.table.pot.length - 1];
        if (playerPosition.isFold && playerPosition.betBalance > 0 && currentPot) {
          currentPot.balance += playerPosition.betBalance;
        }
        user.accBalance = balance;
        user.startBalance = balance;
        clearSeat(position);
      }
    );
  }

  clearSeat(position);
  return {}
}

const clearSeat = (position) => {
  const isDealerPosition = data.position[position].namePos === 'D'

  if (+data.table.turnTimer?.position === +position) {
    clearTurnTimer();
  }
  data.position[position] = {}

  // firstActionPlayer đánh dấu vị trí kết thúc vòng cược. Nếu người rời bàn đang giữ
  // vị trí này thì phải chuyển sang ghế kế tiếp còn chơi, nếu không vòng cược sẽ
  // không bao giờ kết thúc (findNextPosition bỏ qua ghế trống).
  if (+data.table.firstActionPlayer === +position) {
    const nextActionPosition = findNextPosition({ position });
    data.table.firstActionPlayer = +nextActionPosition === +position ? undefined : nextActionPosition;
  }

  // nút dealer (namePos = 'D') phải được chuyển sang ghế còn người,
  // nếu không ván sau (và cả các vòng cược sau) sẽ không tìm thấy dealer.
  if (isDealerPosition) {
    const nextPosition = findNextOccupiedPosition({ position });
    if (nextPosition) {
      data.position[nextPosition].namePos = 'D';
    }
  }

  // Ghế trống không còn giữ tên vị trí: tính lại D, SB, BB, ... cho các ghế còn lại.
  // Đang giữa ván thì không đổi vị trí của những người còn lại (họ đã đánh theo
  // vị trí lúc chia bài), ván sau reset sẽ tính lại.
  if (canUpdatePositionNames()) {
    updatePositionNames();
  }
}

const transferDealerRole = ({ userName }) => {
  let player = data.players.find(x => x.userName === userName)
  if (!player) {
    return { error: 'không tìm thấy người này' }
  }

  data.dealer = userName;
  return {}
}

const findNextPosition = ({ position }) => {
  let foundPosition = undefined;
  let curPosition = +position;
  do {
    curPosition += 1;
    if (curPosition > Object.keys(data.position).length) {
      curPosition = 1;
    }
    if (+curPosition === +position) {
      foundPosition = curPosition;
    }
    if (
      data.position[curPosition].isPlaying
      // && data.position[curPosition].user && data.position[curPosition].user.accBalance > 0
    ) {
      foundPosition = curPosition;
    }
  } while (!foundPosition)
  return foundPosition;
}

const isOnePlayer = () => {
  return Object.keys(data.position)
    .filter(p => data.position[p].user)
    .filter(p => data.position[p].isPlaying)
    .filter(p => !data.position[p].isFold)
    .length === 1
}

const isShowDown = () => {
  return Object.keys(data.position)
    .filter(p => data.position[p].user)
    .filter(p => data.position[p].isPlaying)
    .filter(p => !data.position[p].isFold)
    .filter(p => data.position[p].user.accBalance)
    .length < 2
}

// Gán lại tên vị trí (D, SB, BB, UTG, ...) cho các ghế đang có người, đi theo
// chiều thuận của sòng bài tính từ ghế dealer. Ghế trống không có tên, và bàn
// ít người hơn 9 ghế thì bỏ bớt vị trí theo thứ tự ưu tiên trong positions.js.
// Giữa ván thì giữ nguyên tên vị trí đã dùng để chia bài/chia tiền, chỉ tính lại
// khi bàn không ở giữa ván: ghế đổi người, hết ván, reset...
const canUpdatePositionNames = () => !data.table?.start || !!data.table?.finish

const updatePositionNames = () => {
  const seats = Object.keys(data.position).map(Number).sort((a, b) => a - b)
  const dealerSeat = seats.find((seat) => data.position[seat]?.namePos === 'D')
  seats.forEach((seat) => {
    // ghế trống giữ nguyên {} (không thêm namePos rỗng vào ghế không có người)
    if (data.position[seat]?.user) {
      data.position[seat].namePos = ''
    }
  })
  if (!dealerSeat || !data.position[dealerSeat]?.user) {
    return
  }

  const seatsFromDealer = []
  const dealerIndex = seats.indexOf(dealerSeat)
  seats.forEach((_, index) => {
    const seat = seats[(dealerIndex + index) % seats.length]
    if (data.position[seat]?.user) {
      seatsFromDealer.push(seat)
    }
  })
  const names = getPositionNames(seatsFromDealer.length)
  seatsFromDealer.forEach((seat, index) => {
    data.position[seat].namePos = names[index] || ''
  })
}

const setDealerPosition = ({ userName }) => {
  if (data.table.start) {
    return { error: 'Ván đã bắt đầu không set dealer lại được' }
  }
  let player = data.players.find(x => x.userName === userName)
  if (!player) {
    return { error: 'Không tìm thấy người này' }
  }

  let position = Object.keys(data.position).find(x => data.position[x]?.user?.userName === userName);
  if (!position) {
    return { error: 'Người này không trên bàn chơi' }

  }
  Object.keys(data.position).forEach((p) => data.position[p].namePos = '')
  data.position[position].namePos = 'D';
  updatePositionNames();

  return {}
}

const positionBet = ({ position, bet = 0 }) => {
  let newPos = { ...data.position[position] }
  newPos.betBalance = +Math.min(bet, newPos.user.accBalance);
  newPos.user.accBalance -= newPos.betBalance;
  return newPos
}

const setPositionAction = ({ position, action, amount = 0, isAuto = false }) => {
  data.position[position].action = action;
  data.table.actions = data.table.actions || [];
  data.table.actions.push({
    user: data.position[position].user.userName,
    action,
    amount,
    // action do server tự làm khi hết giờ lượt
    ...(isAuto ? { auto: true } : {}),
  });
}

const resetPositionActions = () => {
  Object.keys(data.position).forEach(p => {
    if (data.position[p].user) {
      data.position[p].action = '';
    }
  })
}

const startGame = () => {
  // Chặn bắt đầu lần 2 (vd FE bấm đúp): nếu không sẽ trừ blind lần nữa, chia thêm 2 lá
  // và ghi đè startBalance bằng số dư đã trừ blind -> thu hồi không hoàn được blind.
  if (data.table.start) {
    return { error: 'Ván đã bắt đầu rồi' }
  }
  [1, 2, 3, 4, 5].forEach(() => {
    data.cards = utils.shuffle(data.cards);
  })

  //set playing
  Object.keys(data.position).forEach(p => {
    if (data.position[p].user?.accBalance > 0) {
      data.position[p].isPlaying = true;
    } else {
      data.position[p].isPlaying = false;
    }
  })

  const totalPlayers = Object.keys(data.position).map(p => data.position[p].user).filter(Boolean)
  if (totalPlayers.length < 2) {
    return { error: 'Chưa đủ người chơi' }

  }
  const playerCanPlay = totalPlayers.filter(x => x.accBalance);
  if (playerCanPlay.length < 2) {
    return { error: 'Người chơi chưa đủ tiền' }
  }

  if (playerCanPlay < totalPlayers) {
    return { error: 'Có người trên bàn chưa có tiền' }
  }

  const dealerPosition = Object.keys(data.position).find(p => data.position[p].namePos === 'D');
  if (!dealerPosition) {
    return { error: 'Không tìm thấy vị trí dealer' };
  }
  const smallBlindPosition = findNextPosition({ position: dealerPosition })
  if (smallBlindPosition === dealerPosition) {
    return { error: 'Không đủ người chơi' };
  }

  // ghi nhớ balance trước khi bắt đầu.
  Object.keys(data.position).forEach(p => {
    if (data.position[p].user) {
      data.position[p].user.startBalance = data.position[p].user.accBalance;
    }
  })

  data.position[smallBlindPosition] = positionBet({ position: smallBlindPosition, bet: data.setting.smallBlind });
  const bigBlindPosition = findNextPosition({ position: smallBlindPosition });
  if (bigBlindPosition === smallBlindPosition) {
    return { error: 'không đủ người chơi big blind' };
  }
  data.position[bigBlindPosition] = positionBet({ position: bigBlindPosition, bet: data.setting.smallBlind * 2 });
  data.table.start = true;
  data.table.currentBet = data.setting.smallBlind * 2;
  // chốt cấu hình timer cho cả ván
  data.table.turnTimeoutSec = getHandTurnTimeoutSec(data.setting);

  return preFlop();

}

const shuffleCards = () => {
  if (data.table.preFlop) {
    return { error: 'Ván đã bắt đầu, đừng sóc lọ nữa' }
  }
  data.cards = utils.shuffle(data.cards)
  return {}
}

const preFlop = () => {
  if (!data.table.start) {
    return { error: 'Ván chưa bắt đầu' }
  }

  if (data.table.finish) {
    return { error: 'Ván đã kết thúc' }
  }

  if (data.table.preFlop) {
    return { error: 'Đã chia bài rồi' }
  }

  const positionPlayings = Object.keys(data.position).filter(p => data.position[p].user && data.position[p].isPlaying);
  if (positionPlayings.length < 2) {
    return { error: 'Không đủ người chơi' }
  }

  let dealerPosition = Object.keys(data.position).find(x => data.position[x].namePos === 'D');
  if (!dealerPosition) {
    return { error: 'Không tìm thấy dealer position' }
  }
  // chia bài cho user

  [1, 2].forEach(() => {
    positionPlayings.forEach(p => {
      let card = data.cards.splice(0, 1);
      data.position[p].cards = [...data.position[p].cards, card[0]];
    })
  })
  updateCurrentResultCards();
  data.table.preFlop = true;

  // find first action player
  let position = dealerPosition
  let count = 0;
  do {
    let nextPosition = findNextPosition({ position });
    if (!data.position[nextPosition].isFold && +data.position[nextPosition].betBalance < +data.position[position].betBalance && +data.position[nextPosition].user.accBalance != 0) {
      data.table.firstActionPlayer = +nextPosition;
    } else {
      position = nextPosition;
      count++;
    }
  } while (!data.table.firstActionPlayer && count < 20)

  if (!data.table.firstActionPlayer) {
    data.table.firstActionPlayer = +dealerPosition;
    [1, 2, 3].forEach(() => {
      data.table.firstActionPlayer = +findNextPosition({ position: data.table.firstActionPlayer })
    })
  }

  setThinking(data.table.firstActionPlayer);

  return {}
}


const setNextDealerAction = () => {
  const dealerPosition = Object.keys(data.position).find(p => data.position[p].namePos === 'D');
  if (!dealerPosition) {
    return { error: 'không tìm thấy dealer' }
  }

  let nextPosition = dealerPosition;
  let count = 0;
  let isFindNext = true;
  let isFound = false
  do {
    count++;
    nextPosition = findNextPosition({ position: nextPosition });
    if (nextPosition != dealerPosition && !data.position[nextPosition].isFold && data.position[nextPosition].user.accBalance != 0) {
      isFindNext = false;
      isFound = true;
    }
    // đã chạy đc 1 vòng
    if (dealerPosition == nextPosition) {
      isFindNext = false;
      isFound = false;
    }
    // loop forever
    if (count > 10) {
      isFindNext = false;
      isFound = false;
    }
  } while (isFindNext)
  if (isFound) {
    data.table.firstActionPlayer = +nextPosition;
    setThinking(nextPosition);
    return {}
  } else {
    return { error: 'Không tìm thấy vị trí action ' }
  }


}

const flop = () => {

  if (!data.table.start) {
    return { error: 'Ván chưa bắt đầu' }
  }

  if (data.table.finish) {
    return { error: 'Ván đã kết thúc' }
  }

  if (!data.table.preFlop) {
    return { error: 'chưa chia pre flop' }
  }


  const positionPlayings = Object.keys(data.position).filter(p => data.position[p].user && data.position[p].isPlaying);
  if (positionPlayings.length < 2) {
    return { error: 'Không đủ người chơi' }
  }

  if (isOnePlayer()) {
    return finish({ isShowDown: false });
  }

  if (isShowDown()) {
    data.table.isShowDown = true;
    data.table.showDownAt = data.table.showDownAt || 'flop'
  }

  let burnCard = data.cards.splice(0, 1);
  data.table.flop = [];
  [1, 2, 3].forEach(() => {
    let card = data.cards.splice(0, 1);
    data.table.flop = [...data.table.flop, card[0]]
  })
  data.cards.push(...burnCard)
  updateCurrentResultCards();

  const dealerPosition = Object.keys(data.position).find(p => data.position[p].namePos === 'D');
  if (!dealerPosition) {
    return { error: 'không tìm thấy dealer' }
  }
  if (data.table.isShowDown) {
    return processNextStepGame();
  }
  return setNextDealerAction();

}

const turn = () => {

  if (!data.table.start) {
    return { error: 'Ván chưa bắt đầu' }
  }

  if (data.table.finish) {
    return { error: 'Ván đã kết thúc' }
  }

  if (!data.table.preFlop) {
    return { error: 'chưa chia pre flop' }
  }

  if (!data.table.flop) {
    return { error: 'chưa chia flop' }
  }

  if (isOnePlayer()) {
    return finish({ isShowDown: false });
  }

  if (isShowDown()) {
    data.table.isShowDown = true;
    data.table.showDownAt = data.table.showDownAt || 'turn'
  }

  let burnCard = data.cards.splice(0, 1);
  data.table.turn = data.cards.splice(0, 1)[0];
  data.cards.push(...burnCard)
  updateCurrentResultCards();

  if (data.table.isShowDown) {
    return processNextStepGame();
  }
  return setNextDealerAction();
}

const river = () => {

  if (!data.table.start) {
    return { error: 'Ván chưa bắt đầu' }
  }

  if (!data.table.preFlop) {
    return { error: 'chưa chia pre flop' }
  }

  if (!data.table.flop) {
    return { error: 'chưa chia flop' }
  }

  if (!data.table.turn) {
    return { error: 'chưa chia turn' }
  }

  if (data.table.finish) {
    return { error: 'Ván đã kết thúc' }
  }

  if (isOnePlayer()) {
    return finish({ isShowDown: false });
  }

  if (isShowDown()) {
    data.table.isShowDown = true;
    data.table.showDownAt = data.table.showDownAt || 'river'
  }

  let burnCard = data.cards.splice(0, 1);
  data.table.river = data.cards.splice(0, 1)[0];
  data.cards.push(...burnCard)
  updateCurrentResultCards();

  if (data.table.isShowDown) {
    return processNextStepGame();
  }
  return setNextDealerAction();
}

// Những ghế có bài mạnh nhất trong positions (nhiều ghế nếu bằng nhau).
const findBestHands = (positions) => {
  let bestHands = [positions[0]];
  if (positions.length > 1) {
    positions.forEach(p => {
      if (p !== bestHands[0]) {
        let compare = utils.compare({
          handA: [...data.table.flop, data.table.turn, data.table.river, ...data.position[p].cards],
          handB: [...data.table.flop, data.table.turn, data.table.river, ...data.position[bestHands[0]].cards],
        })
        if (compare > 0) {
          bestHands = [p]
        } else if (compare == 0) {
          bestHands.push(p)
        }
      }
    })
  }
  return bestHands;
}

const finish = ({ isShowDown = true }) => {

  if (!data.table.start && isShowDown) {
    return { error: 'Ván chưa bắt đầu' }
  }

  if (!data.table.preFlop && isShowDown) {
    return { error: 'chưa chia pre flop' }
  }

  if (!data.table.flop && isShowDown) {
    return { error: 'chưa chia flop' }
  }

  if (!data.table.turn && isShowDown) {
    return { error: 'chưa chia turn' }
  }

  if (!data.table.river && isShowDown) {
    return { error: 'chưa chia river' }
  }

  // so bài chia tiền
  if (isShowDown) {
    updateCurrentResultCards();
    // Đánh dấu bài thắng để client làm tối các lá còn lại. Không suy ra từ winBalance được: người thua vẫn
    // có winBalance > 0 khi được trả lại phần cược thừa hoặc chỉ thắng side pot.
    const inShowDown = Object.keys(data.position).filter(p => data.position[p].isPlaying && !data.position[p].isFold && data.position[p].cards?.length);
    if (inShowDown.length) {
      findBestHands(inShowDown).forEach(p => { data.position[p].isBestHand = true; });
    }
  }


  data.table.pot.forEach(pot => {
    let positions = Object.keys(data.position).filter(p => pot.users.includes(data.position[p].user?.userName) && data.position[p].isPlaying && !data.position[p].isFold);
    const bestHands = findBestHands(positions);
    let winBalance = Math.floor(pot.balance / bestHands.length);
    bestHands.forEach(p => {
      data.position[p].winBalance += winBalance;
    })
  })

  clearTurnTimer();
  data.table.turnId = nextTurnId();
  data.table.finish = true;
  data.table.isShowDown = isShowDown;
  data.table.pot = [
    {
      users: [],
      balance: 0,
      isHavePlayerAllIn: false,
    }
  ]

  return {}
}

const collectTablePot = () => {
  // gom tiền trước vòng tiếp theo 

  data.table.currentBet = 0;
  //split pot

  let betPositions = Object.keys(data.position).filter(p => data.position[p].isPlaying && data.position[p].betBalance > 0 && data.position[p].user);

  if (betPositions.length) {
    do {
      betPositions.sort((a, b) => data.position[a].betBalance - data.position[b].betBalance);
      let minBetBalance = data.position[betPositions[0]].betBalance;
      if (data.table.pot[data.table.pot.length - 1].isHavePlayerAllIn) {
        data.table.pot.push({
          users: [],
          balance: 0,
          isHavePlayerAllIn: false,
        })
      }
      let pot = data.table.pot[data.table.pot.length - 1];
      betPositions.forEach(s => {
        if (!data.position[s].isFold && !pot.users.includes(data.position[s].user.userName)) {
          pot.users.push(data.position[s].user.userName);
        }
        pot.balance += minBetBalance;
        data.position[s].betBalance -= minBetBalance;
        if (data.position[s].user.accBalance == 0 && data.position[s].betBalance == 0) {
          pot.isHavePlayerAllIn = true;
        }
      })
      betPositions = betPositions.filter(p => data.position[p].betBalance > 0);
    } while (betPositions.length)
  }
  resetPositionActions();

}

const processNextStepGame = () => {

  const positionThinking = Object.keys(data.position).find(p => data.position[p].isThinking);
  if (!positionThinking && !data.table.isShowDown) {
    return { error: 'Không tìm thấy vị trí đang action' }
  }
  if (!data.table.isShowDown) {
    data.position[positionThinking].isThinking = false;
    clearTurnTimer();
    if (isOnePlayer()) {
      collectTablePot();
      return finish({ isShowDown: false });
    }
    let nextPosition = positionThinking;
    let count = 0;
    let isFindNext = true;
    let isFound = false
    do {
      count++;
      nextPosition = findNextPosition({ position: nextPosition });
      if (nextPosition != positionThinking && !data.position[nextPosition].isFold && data.position[nextPosition].user.accBalance != 0) {
        isFindNext = false;
        isFound = true;
      }
      // đã chạy đc 1 vòng
      if (data.table.firstActionPlayer == nextPosition) {
        isFindNext = false;
        isFound = false;
      }
      // loop forever
      if (count > 10) {
        isFindNext = false;
        isFound = false;
      }
    } while (isFindNext)
    if (isFound) {
      setThinking(nextPosition);
      return {}
    }
  }

  collectTablePot();

  if (data.table.preFlop && !data.table.flop) {
    return flop();
  }
  if (data.table.flop && !data.table.turn) {
    return turn();
  }
  if (data.table.turn && !data.table.river) {
    return river();
  }

  data.table.showDownAt = data.table.showDownAt || 'space'
  return finish({ isShowDown: true });
}

const playerBet = ({ position, betBalance, isAllIn = false }) => {
  if (!isAllIn) {
    betBalance = Math.round(+betBalance);

    if (Number.isNaN(betBalance)) {
      return { error: 'Số tiền bet phải là số' }
    }
    if (betBalance < data.table.currentBet) {
      return { error: `Số tiền bet phải lớn hơn ${data.table.currentBet}`, }
    }
    if (betBalance < data.setting.smallBlind * 2) {
      return { error: `Số tiền bet phải lớn hơn big blind ${data.setting.smallBlind}`, }
    }
    if (betBalance % data.setting.smallBlind != 0) {
      return { error: `Số tiền bet phải là bội số của ${data.setting.smallBlind}` }
    }
    if (betBalance == 0 && data.table.flop) {
      return { error: 'Số tiền bet không được bằng 0' }
    }
  }
  if (isAllIn) {
    betBalance = data.position[position].user.accBalance + data.position[position].betBalance;
  }

  if (betBalance <= 0) {
    return { error: 'Số tiền bet không nhỏ hơn hoặc bằng 0' }
  }

  if (betBalance > data.position[position].user.accBalance + data.position[position].betBalance) {
    return { error: 'Số tiền bet lớn hơn số tiền hiện có' }
  }
  data.position[position].user.accBalance = data.position[position].user.accBalance + data.position[position].betBalance - betBalance;
  data.position[position].betBalance = +betBalance;
  if (betBalance > data.table.currentBet) {
    if (data.table.preFlop) {
      data.table.firstActionPlayer = +position;
    }
    data.table.currentBet = betBalance;
  }
  if (data.table.preFlop) {
    return processNextStepGame();
  }
  return {}

}

const playerCall = ({ position }) => {
  if (!data.table.preFlop) {
    return { error: 'Action call không hợp lệ' }
  }
  if (data.table.currentBet == 0) {
    return { error: 'Action call không được chấp nhận khi không có ai bet' }
  }
  if (data.position[position].user.accBalance + data.position[position].betBalance < data.table.currentBet) {
    // all-in
    data.position[position].betBalance = data.position[position].user.accBalance + data.position[position].betBalance;
    data.position[position].user.accBalance = 0;

  } else {
    data.position[position].user.accBalance = data.position[position].user.accBalance + data.position[position].betBalance - data.table.currentBet;
    data.position[position].betBalance = data.table.currentBet;
  }

  return processNextStepGame();

}

const playerCheck = ({ position }) => {
  if (data.position[position].betBalance < data.table.currentBet) {
    return { error: 'Không được check' }
  }
  return processNextStepGame();
}

const playerFold = ({ position }) => {
  if (data.position[position].user.accBalance === 0) {
    return { error: 'All in không được fold' }
  }
  data.position[position].isFold = true;
  return processNextStepGame();
}

const playerShowCard = ({ position }) => {
  if (!data.table.finish) {
    return { error: 'Ván chưa kết thúc' }
  }
  if (data.position[position].isFold) {
    return { error: 'Bạn đã bỏ bài' }
  }
  data.position[position].showCard = true;
  return {}
}

const playerAction = ({ userName, type, betBalance = 0, isAllIn = false, isAuto = false }) => {

  if (!data.table.start) {
    return { error: 'ván chưa bắt đầu' }
  }
  if (data.table.finish && type != 'SHOW') {
    return { error: 'Ván vừa kết thúc, chờ ván bắt đầu' }
  }

  let position = Object.keys(data.position).find(x => data.position[x].user?.userName === userName);
  if (!position) {
    return { error: 'Bạn đang không trên bàn' }
  }

  let dataPosition = data.position[position]

  if (!data.table.finish && !dataPosition.isThinking && !(data.table.start && !data.table.preFlop)) {
    return { error: 'Chưa tới lượt' }
  }

  if (!dataPosition.isPlaying) {
    return { error: 'Bạn không có trong lượt chơi' }
  }

  if (data.table.preFlop && dataPosition.betBalance && !dataPosition.user.accBalance) {
    return { error: 'Bạn đã all in' }
  }

  const oldCurrentBet = data.table.currentBet || 0;
  const oldAccBalance = dataPosition.user.accBalance || 0;
  const oldRound = JSON.stringify({
    flop: data.table.flop,
    turn: data.table.turn,
    river: data.table.river,
    finish: data.table.finish,
  });
  let rs = {};

  switch (type) {
    case 'BET':
      rs = playerBet({ position, betBalance, isAllIn })
      break;
    case 'CHECK':
      rs = playerCheck({ position })
      break;
    case 'CALL':
      rs = playerCall({ position })
      break;
    case 'FOLD':
      rs = playerFold({ position })
      break;
    case 'SHOW':
      return playerShowCard({ position })
    default:
      return { error: 'Không có action nào đc diễn ra' }
  }

  if (!rs.error) {
    const newBetBalance = data.position[position].betBalance || 0;
    const amount = Math.min(oldAccBalance, newBetBalance);
    let action = type.toLowerCase();

    if (type === 'BET') {
      if (isAllIn || data.position[position].user.accBalance === 0) {
        action = 'all-in';
      } else if (oldCurrentBet > 0 && newBetBalance > oldCurrentBet) {
        action = 'raise';
      } else {
        action = 'bet';
      }
    }

    if (type === 'CALL' && data.position[position].user.accBalance === 0) {
      action = 'all-in';
    }

    setPositionAction({ position, action, amount, isAuto });
    const newRound = JSON.stringify({
      flop: data.table.flop,
      turn: data.table.turn,
      river: data.table.river,
      finish: data.table.finish,
    });
    if (oldRound !== newRound) {
      resetPositionActions();
    }
  }

  return rs;
}

const reset = () => {
  const table = data.table;
  return runExclusive(async () => {
    // Bấm nhiều lần: lần đầu đã dọn đúng ván này rồi (bàn đã có table mới).
    if (data.table !== table) return {};

    if (!data.table.finish) {
      clearTable();
      return {};
    }

    const balances = {};
    const players = [];
    Object.keys(data.position).forEach(p => {
      const { user, winBalance, betBalance, isPlaying } = data.position[p];
      if (!user) return;
      balances[p] = user.accBalance + (winBalance || 0) + (betBalance || 0);
      players.push({
        userName: user.userName,
        startBalance: user.startBalance,
        balance: balances[p],
        isPlaying: !!isPlaying,
      });
    })
    return saveHand(
      { players, pokerLog: JSON.parse(JSON.stringify(data)) },
      () => clearTable(balances)
    );
  });
}

// Dọn bàn cho ván mới. balances: số dư cuối ván theo ghế, đã lưu DB; bỏ trống khi thu hồi ván
// đang chơi dở.
const clearTable = (balances) => {
  // Thu hồi ván đang chơi dở (đã bắt đầu, chưa kết thúc): ván bị huỷ nên giữ nguyên
  // nút dealer, ván chơi lại phải đúng D/SB/BB như cũ. Chỉ chuyển nút khi ván đã xong.
  const isUndoHand = !!data.table.start && !data.table.finish;
  let dealerPosition = Object.keys(data.position).find(p => data.position[p].namePos == 'D');
  if (dealerPosition && !isUndoHand) {
    const nextDealerPosition = findNextPosition({ position: dealerPosition });
    data.position[dealerPosition].namePos = ''
    data.position[nextDealerPosition].namePos = 'D'
  }
  // Nút dealer vừa chuyển sang ghế kế tiếp nên phải tính lại toàn bộ tên vị trí
  // trước khi reset từng ghế (reset giữ lại namePos của ghế).
  updatePositionNames();
  Object.keys(data.position).forEach(p => {
    const { user, isPlaying, namePos } = data.position[p];
    if (user && balances) {
      user.accBalance = balances[p];
      user.startBalance = balances[p];
    } else if (user && isUndoHand && isPlaying) {
      user.accBalance = user.startBalance;
    }
    data.position[p] = {
      ...POSITION,
      user,
      namePos,
    }
  })
  clearTurnTimer();
  data.cards = [...initCards]
  data.table = JSON.parse(JSON.stringify(initTable))
}

const setShowDownAt = (value) => data.table.showDownAt = value;

const showAllCards = () => {
  if (data.table.river) {
    return { error: 'Hết bài để show rồi' }
  }
  if (!data.table.finish) {
    return { error: 'Ván chưa kết thúc' }
  }
  if (!data.table.start) {
    return { error: 'Ván chưa bắt đầu' }
  }
  if (!data.table.flop) {
    let burnCard = data.cards.splice(0, 1);
    data.table.Flop = [];
    [1, 2, 3].forEach(() => {
      let card = data.cards.splice(0, 1);
      data.table.flop = [...data.table.flop, card[0]]
    })
    data.cards.push(...burnCard)
  }
  if (!data.table.turn) {
    let burnCard = data.cards.splice(0, 1);
    data.table.turn = data.cards.splice(0, 1)[0];
    data.cards.push(...burnCard)
  }
  if (!data.table.river) {
    let burnCard = data.cards.splice(0, 1);
    data.table.river = data.cards.splice(0, 1)[0];
    data.cards.push(...burnCard)
  }
  return {}
}

const playerTip = ({ tip, userName }) => {

  if (data.table.start && !data.table.finish) {
    return { error: 'Vô ván rồi k đc tip' }
  }

  let position = Object.keys(data.position).find(x => data.position[x].user?.userName === userName);
  if (!position) {
    return { error: 'Bạn đang không trên bàn' }
  }
  let balance = Math.round(+tip);
  if (Number.isNaN(balance)) {
    return { error: 'Số tiền tip phải là số' }
  }
  if (balance < 1) {
    return { error: 'Số tiền tip không được < 1' }
  }

  if (data.position[position].user.accBalance + data.position[position].winBalance < balance) {
    return { error: 'Bạn k đủ tiền để tip' }
  }
  data.position[position].winBalance -= balance;
  if (data.position[position].winBalance < 0) {
    data.position[position].user.accBalance += data.position[position].winBalance;
    data.position[position].winBalance = 0;
  }
  return {}
}

let pendingBalanceReset = null;
const resetBalanceAllPlayers = () => {
  // Bấm nhiều lần khi lần trước chưa xong: dùng chung kết quả, không ghi log lần nữa.
  if (!pendingBalanceReset) {
    pendingBalanceReset = runExclusive(async () => {
      // Kết quả ván chưa nằm trong DB: đưa số dư về 0 lúc này thì tiền của ván sẽ được ghi
      // sau lần reset, làm sai kỳ báo cáo mới.
      if (data.table.start) {
        return { error: 'Đang có ván bài, bấm "Thu dọn" xong rồi mới reset số dư', status: 400 };
      }
      return saveThenApply(() => db.resetBalanceAllPlayers(), () => {
        const seated = Object.values(data.position).map(x => x.user).filter(Boolean);
        [...data.players, ...seated].forEach(user => {
          user.accBalance = 0;
          user.startBalance = 0;
        })
      });
    }).finally(() => { pendingBalanceReset = null; });
  }
  return pendingBalanceReset;
}

module.exports = {
  setData,
  getData,
  authDealer,
  runExclusive,
  addPlayer,
  loadPlayer,
  setDealer,
  getRoomInfo,
  updateSetting,
  updateProfile,
  getAllPlayers,
  joinTable,
  removeFromTable,
  transferDealerRole,
  setDealerPosition,
  startGame,
  shuffleCards,
  preFlop,
  playerAction,
  reset,
  removeDealer,
  setShowDownAt,
  showAllCards,
  playerTip,
  resetBalanceAllPlayers,
  setOnAutoAction,
  handleTurnTimeout,
  getAutoActionType,
  getHandTurnTimeoutSec,
  clearTurnTimer,
  DEFAULT_TURN_TIMEOUT_SEC,
  STREET_EXTRA_SEC,
}
