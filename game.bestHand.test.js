const game = require('./game')
const db = require('./db')

jest.mock('./db');

const BOARD = ['2s', '7d', '9c', 'Jh', '3d'];

// Dựng bàn đang ở river, mọi người đã cược xong; người ở ghế cuối check để kết thúc ván.
const setup = ({ hands, board = BOARD, pot, folded = [] }) => {
  const names = Object.keys(hands);
  const position = {};
  for (let i = 1; i <= 9; i++) position[i] = {};
  names.forEach((userName, i) => {
    position[i + 1] = {
      user: { userName, accBalance: 100, startBalance: 100 },
      betBalance: 0,
      isFold: folded.includes(userName),
      namePos: i === 0 ? 'D' : '',
      cards: hands[userName],
      isThinking: i === names.length - 1,
      isPlaying: true,
      winBalance: 0,
      showCard: false,
      action: '',
    };
  });
  game.setData({
    setting: { smallBlind: 1 },
    players: names.map((userName) => ({ userName, accBalance: 100 })),
    position,
    table: {
      start: true, preFlop: true, finish: false, isShowDown: false,
      flop: board.slice(0, 3), turn: board[3], river: board[4],
      firstActionPlayer: 1, currentBet: 0, actions: [],
      pot: pot || [{ users: names.filter((n) => !folded.includes(n)), balance: 60, isHavePlayerAllIn: false }],
    },
    cards: [],
  });
  return names[names.length - 1];
}

const view = (userName, showDownAt) => game.getRoomInfo({ userName, showDownAt });
const best = (state) => Object.values(state.position).filter((p) => p.isBestHand).map((p) => p.user.userName);

describe('isBestHand: đánh dấu bài thắng lúc showdown', () => {
  test('chỉ đánh dấu bài thắng, và chỉ gửi ở frame cuối', () => {
    const last = setup({ hands: { a: ['Js', 'Jc'], b: ['Ah', 'Kh'] } });
    expect(best(view('a'))).toEqual([]);
    expect(game.playerAction({ userName: last, type: 'CHECK' }).error).toBeUndefined();

    ['flop', 'turn', 'river', 'space'].forEach((frame) => {
      expect(JSON.stringify(view('b', frame))).not.toContain('isBestHand');
    });
    expect(best(view('a'))).toEqual(['a']);
    expect(best(view('b'))).toEqual(['a']);
    expect(view('b').position[1].resultCard.cards.map((c) => c.data).sort())
      .toEqual(['Js', 'Jc', 'Jh', '9c', '7d'].sort());
  })

  test('hoà: đánh dấu mọi người có bài bằng nhau', () => {
    const last = setup({ hands: { a: ['As', 'Kc'], b: ['Ah', 'Kh'], c: ['5s', '6h'] } });
    game.playerAction({ userName: last, type: 'CHECK' });
    expect(best(view('c'))).toEqual(['a', 'b']);
  })

  test('side pot / trả lại cược thừa: người thua có winBalance vẫn không bị đánh dấu', () => {
    const last = setup({
      hands: { a: ['Js', 'Jc'], b: ['As', 'Ad'], c: ['Kh', 'Kc'] },
      pot: [
        { users: ['a', 'b', 'c'], balance: 30, isHavePlayerAllIn: true },
        { users: ['b', 'c'], balance: 40, isHavePlayerAllIn: true },
        { users: ['c'], balance: 15, isHavePlayerAllIn: false },
      ],
    });
    game.playerAction({ userName: last, type: 'CHECK' });
    const state = view('a');
    expect([1, 2, 3].map((p) => state.position[p].winBalance)).toEqual([30, 40, 15]);
    expect(best(state)).toEqual(['a']);
  })

  test('người đã fold không được đánh dấu dù bài mạnh nhất, bài của họ vẫn kín', () => {
    const last = setup({ hands: { a: ['Js', 'Jc'], b: ['As', 'Ad'], c: ['5h', '6c'] }, folded: ['a'] });
    game.playerAction({ userName: last, type: 'CHECK' });
    const state = view('c');
    expect(best(state)).toEqual(['b']);
    expect(state.position[1].cards).toEqual(['u', 'u']);
    expect(state.position[1].resultCard).toBeUndefined();
    expect(JSON.stringify(state)).not.toMatch(/Js|Jc/);
  })

  test('thắng do mọi người fold: không đánh dấu, không gửi bài hay 5 lá cho người khác', () => {
    const last = setup({ hands: { a: ['Js', 'Jc'], b: ['As', 'Ad'] } });
    game.playerAction({ userName: last, type: 'FOLD' });
    const state = view('b');
    expect(state.table.finish).toBe(true);
    expect(best(state)).toEqual([]);
    expect(state.position[1].winBalance).toBe(60);
    expect(state.position[1].cards).toEqual(['u', 'u']);
    expect(JSON.stringify(state.position[1])).not.toMatch(/Js|Jc|resultCard/);
  })

  test('thu dọn sang ván mới: hết đánh dấu và hết kết quả bài', async () => {
    db.saveHandResult.mockResolvedValue({});
    const last = setup({ hands: { a: ['Js', 'Jc'], b: ['Ah', 'Kh'] } });
    game.playerAction({ userName: last, type: 'CHECK' });
    expect((await game.reset()).error).toBeUndefined();
    expect(JSON.stringify(view('a'))).not.toMatch(/isBestHand|resultCard/);
  })
})
