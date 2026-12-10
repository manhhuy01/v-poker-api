// Recap 2026: các hàm thuần (không đụng DB) để tính thống kê "year in review".
// Dữ liệu đầu vào:
// - poker_log.data: snapshot bàn lúc reset() sau khi ván kết thúc (xem game.js reset()).
//   Mỗi position có user { userId, userName, accBalance, startBalance }, cards (2 lá tẩy),
//   isFold, isPlaying, betBalance, winBalance. table có flop/turn/river, isShowDown và
//   actions [{ user, action, amount }] (actions chỉ có từ 2026-08-21, ván cũ không có).
// - game_log: mỗi ván/người 1 dòng (amount luôn dương, type 'win' | 'lose'); ván hoà vốn
//   không có dòng nào.
// - transaction_log type 'deposit': nạp thêm (rebuy).
const utils = require('./utils');

// Giờ Việt Nam cố định UTC+7, không có DST.
const TZ_OFFSET_MS = 7 * 60 * 60 * 1000;
const WINDOW = {
  from: '2026-01-01T00:00:00+07:00',
  to: '2027-01-01T00:00:00+07:00', // hết ngày 31/12/2026 (exclusive)
};
const MAX_SERIES_POINTS = 120;
const MIN_HANDS_FOR_RATE_AWARD = 30;
const MIN_HANDS_FOR_LUCKY_CARDS = 3;

const round = (n, digits = 4) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};
const ratio = (num, den) => (den > 0 ? round(num / den) : null);

const localParts = (value) => {
  const d = new Date(new Date(value).getTime() + TZ_OFFSET_MS);
  return {
    date: d.toISOString().slice(0, 10),
    month: d.getUTCMonth() + 1,
    hour: d.getUTCHours(),
  };
};

// ---------- hole cards ----------
const RANK_ORDER = '23456789TJQKA';
const parseCard = (card) => {
  const m = typeof card === 'string' && card.match(/^(10|[2-9JQKA])([shdc])$/);
  if (!m) return null;
  return { rank: m[1] === '10' ? 'T' : m[1], suit: m[2] };
};

// ['Ah','Kh'] -> 'AKs', ['Kd','Ah'] -> 'AKo', ['7s','7d'] -> '77', ['10s','9s'] -> 'T9s'
const holeCardForm = (cards) => {
  if (!Array.isArray(cards) || cards.length !== 2) return null;
  const a = parseCard(cards[0]);
  const b = parseCard(cards[1]);
  if (!a || !b) return null;
  const [hi, lo] = RANK_ORDER.indexOf(a.rank) >= RANK_ORDER.indexOf(b.rank) ? [a, b] : [b, a];
  if (hi.rank === lo.rank) return hi.rank + lo.rank;
  return hi.rank + lo.rank + (hi.suit === lo.suit ? 's' : 'o');
};

// entries: [{ cards, net }] -> { cards, combo, hands, net } | null
// Nhóm theo dạng (AKs/AKo/77), chọn nhóm có net cao nhất (>0) với ít nhất minHands ván.
// cards là 1 cặp lá thật thuộc nhóm đó (ván thắng nhiều nhất) để FE vẽ lá bài.
const luckiestHoleCards = (entries, minHands = MIN_HANDS_FOR_LUCKY_CARDS) => {
  const groups = new Map();
  entries.forEach(({ cards, net }) => {
    const combo = holeCardForm(cards);
    if (!combo) return;
    const g = groups.get(combo) || { combo, hands: 0, net: 0, cards, bestNet: -Infinity };
    g.hands += 1;
    g.net += net;
    if (net > g.bestNet) {
      g.bestNet = net;
      g.cards = cards;
    }
    groups.set(combo, g);
  });
  let best = null;
  groups.forEach((g) => {
    if (g.hands < minHands || g.net <= 0) return;
    if (!best || g.net > best.net || (g.net === best.net && g.hands > best.hands)) best = g;
  });
  return best ? { cards: best.cards, combo: best.combo, hands: best.hands, net: round(best.net, 2) } : null;
};

// ---------- streaks ----------
// results: dãy net theo thời gian. Ván hoà (0) bỏ qua, không cắt chuỗi
// (fold pre-flop không mất blind rất hay gặp, tính vào thì chuỗi gần như luôn bị cắt).
const longestStreaks = (results) => {
  let win = 0; let lose = 0; let curWin = 0; let curLose = 0;
  results.forEach((r) => {
    if (r > 0) {
      curWin += 1; curLose = 0;
    } else if (r < 0) {
      curLose += 1; curWin = 0;
    }
    if (curWin > win) win = curWin;
    if (curLose > lose) lose = curLose;
  });
  return { longestWinStreak: win, longestLoseStreak: lose };
};

// ---------- style ----------
// counters: { hands, folds, showdowns, actionHands, raiseHands, allInHands }
// foldRate/showdownRate: trên mọi ván (isFold, table.isShowDown có từ đầu).
// raiseRate/allInRate: chỉ trên các ván có table.actions (từ 2026-08-21); không có -> null.
const styleRates = (c) => ({
  foldRate: ratio(c.folds, c.hands),
  raiseRate: ratio(c.raiseHands, c.actionHands),
  allInRate: ratio(c.allInHands, c.actionHands),
  showdownRate: ratio(c.showdowns, c.hands),
});

// ---------- downsampling ----------
// Giữ điểm đầu + cuối, lấy đều ở giữa; series đã sắp theo thời gian.
const downsample = (series, max = MAX_SERIES_POINTS) => {
  if (!Array.isArray(series) || series.length <= max) return series || [];
  if (max <= 1) return [series[series.length - 1]];
  const out = [];
  const step = (series.length - 1) / (max - 1);
  for (let i = 0; i < max; i += 1) out.push(series[Math.round(i * step)]);
  return out;
};

// ---------- best hand ----------
const HAND_LABELS = {
  highHand: 'High Card',
  onePair: 'One Pair',
  twoPair: 'Two Pair',
  totk: 'Three of a Kind',
  straight: 'Straight',
  flush: 'Flush',
  fullHouse: 'Full House',
  quad: 'Four of a Kind',
  straightFlush: 'Straight Flush',
};
const compareMadeHands = (a, b) => {
  if (a.value !== b.value) return a.value - b.value;
  for (let i = 0; i < 5; i += 1) {
    const d = (a.cards[i]?.value || 0) - (b.cards[i]?.value || 0);
    if (d) return d;
  }
  return 0;
};

// ---------- hand extraction ----------
// row: { id, created_at, position, actions, isShowDown, flop, turn, river }
// Trả về hand gọn: chỉ người có isPlaying, net = số dư cuối - startBalance (giống reset()).
const extractHand = (row) => {
  const position = row.position || {};
  const players = [];
  Object.keys(position).forEach((k) => {
    const p = position[k];
    if (!p || !p.user || !p.isPlaying || !p.user.userName) return;
    const end = (+p.user.accBalance || 0) + (+p.winBalance || 0) + (+p.betBalance || 0);
    players.push({
      userName: p.user.userName,
      cards: Array.isArray(p.cards) ? p.cards : [],
      isFold: !!p.isFold,
      winBalance: +p.winBalance || 0,
      net: end - (+p.user.startBalance || 0),
    });
  });
  const board = [
    ...(Array.isArray(row.flop) ? row.flop : []),
    ...(row.turn ? [row.turn] : []),
    ...(row.river ? [row.river] : []),
  ];
  let actionsByUser = null;
  if (Array.isArray(row.actions) && row.actions.length) {
    actionsByUser = new Map();
    row.actions.forEach((a) => {
      if (!a || !a.user) return;
      const set = actionsByUser.get(a.user) || new Set();
      set.add(a.action);
      actionsByUser.set(a.user, set);
    });
  }
  return {
    id: row.id,
    createdAt: row.created_at,
    showdown: !!row.isShowDown,
    board,
    actionsByUser,
    players,
  };
};

// ---------- aggregation ----------
const newUserStat = (userName) => ({
  userName,
  hands: 0, won: 0, lost: 0, folds: 0, showdowns: 0,
  actionHands: 0, raiseHands: 0, allInHands: 0,
  results: [],
  days: new Set(),
  months: new Array(12).fill(0),
  hours: new Array(24).fill(0),
  holeCards: [],
  best: null,
  mates: new Map(),
  nemesis: new Map(),
  victim: new Map(),
});

const addTo = (map, key, v) => map.set(key, (map.get(key) || 0) + v);
const topOf = (map) => {
  let best = null;
  map.forEach((v, k) => {
    if (!best || v > best[1]) best = [k, v];
  });
  return best;
};
const argMax = (arr) => arr.reduce((bi, v, i) => (v > arr[bi] ? i : bi), 0);

const createAggregator = () => {
  const users = new Map();
  const table = {
    totalHands: 0,
    totalPotChips: 0,
    biggestPot: null,
    days: new Map(),
  };
  const getUser = (name) => {
    let u = users.get(name);
    if (!u) {
      u = newUserStat(name);
      users.set(name, u);
    }
    return u;
  };

  const addHand = (row) => {
    const hand = extractHand(row);
    if (!hand.players.length) return;
    const { date, month, hour } = localParts(hand.createdAt);

    table.totalHands += 1;
    addTo(table.days, date, 1);
    let pot = 0;
    let potWinner = null;
    hand.players.forEach((p) => {
      pot += p.winBalance;
      if (p.winBalance > 0 && (!potWinner || p.winBalance > potWinner.winBalance)) potWinner = p;
    });
    table.totalPotChips += pot;
    if (pot > 0 && (!table.biggestPot || pot > table.biggestPot.amount)) {
      table.biggestPot = { amount: pot, pokerLogId: hand.id, date, winner: potWinner?.userName || null };
    }

    const winners = hand.players.filter((p) => p.net > 0);
    const losers = hand.players.filter((p) => p.net < 0);
    const fullBoard = hand.board.length === 5;

    hand.players.forEach((p) => {
      const u = getUser(p.userName);
      u.hands += 1;
      if (p.net > 0) u.won += 1;
      if (p.net < 0) u.lost += 1;
      if (p.net !== 0) u.results.push(p.net);
      u.days.add(date);
      u.months[month - 1] += 1;
      u.hours[hour] += 1;
      if (p.isFold) u.folds += 1;
      if (hand.showdown && !p.isFold) u.showdowns += 1;
      if (hand.actionsByUser) {
        u.actionHands += 1;
        const acts = hand.actionsByUser.get(p.userName);
        if (acts && (acts.has('raise') || acts.has('bet'))) u.raiseHands += 1;
        if (acts && acts.has('all-in')) u.allInHands += 1;
      }
      if (p.cards.length === 2) u.holeCards.push({ cards: p.cards, net: p.net });

      // Bài mạnh nhất: chỉ ván lật bài (showdown), người chưa fold, đủ 5 lá board.
      if (hand.showdown && !p.isFold && fullBoard && p.cards.length === 2) {
        try {
          const made = utils.getHighestCards([...hand.board, ...p.cards]);
          if (!u.best || compareMadeHands(made, u.best.made) > 0) {
            u.best = { made, pokerLogId: hand.id, date };
          }
        } catch (e) { /* lá bài lỗi định dạng: bỏ qua */ }
      }

      hand.players.forEach((o) => {
        if (o.userName !== p.userName) addTo(u.mates, o.userName, 1);
      });
      // Nemesis/victim (xấp xỉ): chia đều phần thua của mình cho những người thắng ván đó.
      if (p.net < 0 && winners.length) {
        winners.forEach((w) => addTo(u.nemesis, w.userName, -p.net / winners.length));
      }
      if (p.net > 0 && losers.length) {
        losers.forEach((l) => addTo(u.victim, l.userName, -l.net / winners.length));
      }
    });
  };

  // gameLogs: sắp theo user rồi created_at: { username, amount, type, balance_after, poker_log_id, created_at }
  // deposits: [{ username, count, total }]
  const finalize = ({ gameLogs = [], deposits = [] } = {}) => {
    const money = new Map();
    gameLogs.forEach((g) => {
      const name = g.username;
      if (!name) return;
      let m = money.get(name);
      if (!m) {
        m = { net: 0, minCum: 0, daily: new Map(), biggestWin: null, worstLoss: null };
        money.set(name, m);
      }
      const amount = (g.type === 'lose' ? -1 : 1) * Math.abs(+g.amount || 0);
      const { date } = localParts(g.created_at);
      m.net += amount;
      if (m.net < m.minCum) m.minCum = m.net;
      if (g.balance_after !== null && g.balance_after !== undefined) m.daily.set(date, +g.balance_after);
      const ref = { amount: round(amount, 2), pokerLogId: g.poker_log_id || null, date };
      if (amount > 0 && (!m.biggestWin || amount > m.biggestWin.amount)) m.biggestWin = ref;
      if (amount < 0 && (!m.worstLoss || amount < m.worstLoss.amount)) m.worstLoss = ref;
    });
    const rebuys = new Map(deposits.map((d) => [d.username, { count: +d.count || 0, total: round(+d.total || 0, 2) }]));

    const recaps = new Map();
    users.forEach((u) => {
      const m = money.get(u.userName) || { net: 0, minCum: 0, daily: new Map(), biggestWin: null, worstLoss: null };
      const busiestIdx = argMax(u.months);
      const mate = topOf(u.mates);
      const nem = topOf(u.nemesis);
      const vic = topOf(u.victim);
      recaps.set(u.userName, {
        userName: u.userName,
        window: WINDOW,
        // winRate = won / (won + lost): bỏ ván hoà vốn (thường là fold không mất gì); 0 nếu chưa có ván thắng/thua.
        hands: { played: u.hands, won: u.won, lost: u.lost, winRate: ratio(u.won, u.won + u.lost) || 0 },
        activeDays: u.days.size,
        busiestMonth: { month: busiestIdx + 1, hands: u.months[busiestIdx] },
        favoriteHour: argMax(u.hours),
        net: round(m.net, 2),
        balanceSeries: downsample(
          [...m.daily.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, balance]) => ({ date, balance })),
        ),
        biggestWin: m.biggestWin,
        worstLoss: m.worstLoss,
        ...longestStreaks(u.results),
        style: styleRates(u),
        luckyHoleCards: luckiestHoleCards(u.holeCards),
        bestHand: u.best
          ? { name: HAND_LABELS[u.best.made.name] || u.best.made.name, key: u.best.made.name, pokerLogId: u.best.pokerLogId, date: u.best.date }
          : null,
        tableMate: mate ? { userName: mate[0], hands: mate[1] } : null,
        nemesis: nem && nem[1] > 0 ? { userName: nem[0], chipsLost: round(nem[1], 2) } : null,
        victim: vic && vic[1] > 0 ? { userName: vic[0], chipsWon: round(vic[1], 2) } : null,
        rebuys: rebuys.get(u.userName) || { count: 0, total: 0 },
        rank: null,
        _comeback: round(m.net - m.minCum, 2),
      });
    });

    const leaderboard = [...recaps.values()]
      .map((r) => ({ userName: r.userName, net: r.net, hands: r.hands.played, winRate: r.hands.winRate }))
      .sort((a, b) => b.net - a.net || b.hands - a.hands || (a.userName < b.userName ? -1 : 1));
    leaderboard.forEach((row, i) => {
      recaps.get(row.userName).rank = { byNet: i + 1, totalPlayers: leaderboard.length };
    });

    const all = [...recaps.values()];
    const pick = (list, score, valueOf = score) => {
      let best = null;
      list.forEach((r) => {
        const s = score(r);
        if (s === null || s === undefined) return;
        if (!best || s > best.s) best = { r, s };
      });
      return best ? { userName: best.r.userName, value: valueOf(best.r) } : null;
    };
    const statOf = (r) => users.get(r.userName);
    const eligible = all.filter((r) => r.hands.played >= MIN_HANDS_FOR_RATE_AWARD);
    // luckiest dùng winRate nên ngưỡng tính theo số ván có thắng/thua (won + lost).
    const decidedEligible = all.filter((r) => r.hands.won + r.hands.lost >= MIN_HANDS_FOR_RATE_AWARD);
    const awardDefs = [
      ['allInKing', pick(all, (r) => (statOf(r).allInHands > 0 ? statOf(r).allInHands : null))],
      ['mostPatient', pick(eligible, (r) => r.style.foldRate)],
      ['grinder', pick(all, (r) => r.hands.played)],
      ['luckiest', pick(decidedEligible, (r) => r.hands.winRate)],
      ['biggestDonor', pick(all, (r) => (r.net < 0 ? -r.net : null), (r) => r.net)],
      ['comeback', pick(all, (r) => (r._comeback > 0 ? r._comeback : null), (r) => r._comeback)],
    ];
    const awards = awardDefs.filter(([, a]) => a).map(([key, a]) => ({ key, userName: a.userName, value: a.value }));

    recaps.forEach((r) => { delete r._comeback; });

    let busiestDay = null;
    table.days.forEach((hands, date) => {
      if (!busiestDay || hands > busiestDay.hands) busiestDay = { date, hands };
    });

    return {
      recaps,
      users: leaderboard
        .filter((r) => r.hands > 0)
        .map((r) => ({ userName: r.userName }))
        .sort((a, b) => a.userName.localeCompare(b.userName, 'en', { sensitivity: 'base' })),
      table: {
        window: WINDOW,
        totalHands: table.totalHands,
        totalPlayers: leaderboard.length,
        totalPotChips: round(table.totalPotChips, 2),
        biggestPot: table.biggestPot,
        busiestDay,
        leaderboard,
        awards,
      },
    };
  };

  return { addHand, finalize };
};

module.exports = {
  WINDOW,
  MAX_SERIES_POINTS,
  localParts,
  holeCardForm,
  luckiestHoleCards,
  longestStreaks,
  styleRates,
  downsample,
  extractHand,
  createAggregator,
};
