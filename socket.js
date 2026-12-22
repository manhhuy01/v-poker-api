const tokenCache = require('./tokenCache')
const game = require('./game')
const chat = require('./chat')
const charm = require('./charm')
const { runPlayerAction } = require('./playerAction')
const utils = require('./utils.js')
const { socketCorsOptions } = require('./corsConfig')
let io

let chainUpdate = false;

const defaultRoom = 'v-poker-room-1'

// Payload do client gửi có thể thiếu hoặc sai kiểu; lỗi trong handler socket làm dừng process.
const toObject = (payload) => (payload && typeof payload === 'object' ? payload : {})

const updateGame = (userName) => {
  let data = game.getRoomInfo({ userName })
  io.to(userName).emit('data', data);
}

const updateAllPlayer = async () => {
  let players = game.getAllPlayers();
  let gameData = game.getData();
  if (gameData.table.showDownAt) {
    chainUpdateToAllPlayer()
  } else {
    players.forEach((player) => {
      let data = game.getRoomInfo({ userName: player.userName })
      io.to(player.userName).emit('data', data);
    })
  }

}

const chainUpdateToAllPlayer = async () => {
  if (!chainUpdate) {
    chainUpdate = true;
    let players = game.getAllPlayers();
    let data = game.getData();
    switch (data.table.showDownAt) {
      case 'flop':
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'flop' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(3000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'turn' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(3000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'river' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(3000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'space' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(1500)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName })
          io.to(player.userName).emit('data', data);
        })
        break;
      case 'turn':
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'turn' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(3000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'river' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(3000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'space' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(1500)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName })
          io.to(player.userName).emit('data', data);
        })
        break;
      case 'river':
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'river' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(3000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'space' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(1500)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName })
          io.to(player.userName).emit('data', data);
        })
        break;
      case 'space':
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName, showDownAt: 'space' })
          io.to(player.userName).emit('data', data);
        })
        await utils.sleep(1000)
        players.forEach((player) => {
          let data = game.getRoomInfo({ userName: player.userName })
          io.to(player.userName).emit('data', data);
        })
        break;
      default:
        break;
    }
    game.setShowDownAt(undefined);
    chainUpdate = false;

  }

}

const notifyToAllPlayer = (data) => {
  io.to(defaultRoom).emit('notification', data)
}

// Sau một action (REST hoặc socket): gửi state mới cho cả bàn, và báo âm thanh nếu thành công.
// Action trùng/của lượt đã qua không đổi gì nên không gửi lại.
const publishPlayerAction = ({ broadcast, notify, type, userName }) => {
  if (broadcast) updateAllPlayer();
  if (notify) notifyToAllPlayer({ id: Math.random(), action: type, userName });
}

const init = (http) => {
  io = require('socket.io')(http, {
    cors: socketCorsOptions,
    // Nén frame WebSocket (permessage-deflate) cho message >= 1KB: state bàn gửi mỗi
    // thao tác ~3-11KB JSON, nén còn ~0.5-1KB -> nhanh hơn rõ trên mạng chậm (3G).
    perMessageDeflate: { threshold: 1024 },
  });

  // Hết giờ lượt: game.js tự FOLD/CHECK qua playerAction, ở đây chỉ broadcast state mới.
  game.setOnAutoAction(({ userName, type, result }) => {
    if (!result?.error) {
      console.log(`turn timer: hết giờ, tự ${type} cho ${userName}`);
    }
    updateAllPlayer();
  });

  io.on("connection", async (socket) => {
    try {
      const token = socket.handshake.query.token;
      let userName;
      try {
        // Nguyên chuỗi trong token, giống hệt REST (auth.decryptToken).
        userName = tokenCache.decryptToken(token)
      } catch (err) {
        userName = undefined;
      }
      if (!userName) {
        // Token sai: báo cho client rồi chủ động ngắt. Client nhận reason
        // 'io server disconnect' sẽ KHÔNG tự reconnect và chuyển về /login
        // (trước đây socket bị bỏ treo, client đứng ở màn loading mãi).
        socket.emit('auth_error');
        socket.disconnect(true);
        return;
      }

      // Người chơi action qua socket, trả kết quả bằng ack { status, error? } (cùng nội dung
      // với REST). Ack gửi trước khi broadcast để người bấm nhận phản hồi sớm nhất.
      // Đăng ký trước khi chờ DB, rồi báo 'actionReady' để client biết server này nhận action
      // qua socket (server cũ không gửi -> client dùng REST).
      socket.on('playerAction', (payload, ack) => {
        const rs = runPlayerAction({ userName, payload })
        if (typeof ack === 'function') ack({ status: rs.status, ...rs.body })
        publishPlayerAction(rs)
      })
      socket.emit('actionReady')

      const loaded = await game.loadPlayer({ userName })
      if (loaded.error) {
        if (loaded.notFound) {
          socket.emit('auth_error');
          socket.disconnect(true);
        } else {
          // DB lỗi tạm thời: ngắt ở tầng transport để client tự kết nối lại, không về /login.
          socket.conn.close();
        }
        return;
      }
      socket.join(defaultRoom)
      socket.join(userName);
      updateAllPlayer();
      io.to(defaultRoom).emit('chat', chat.getData());

      socket.on('sendMessage', (payload) => {
        const { message, userName: sender } = toObject(payload)
        if (typeof message !== 'string' || !message || typeof sender !== 'string') return
        chat.setMessage({ message, userName: sender })
        let players = game.getAllPlayers();
        players.forEach((player) => {
          io.to(player.userName).emit('chat', chat.getData());
        })
      })

      // userName comes from the verified token, not from the client payload.
      socket.on('sendCharm', (payload) => {
        const { type, value } = toObject(payload)
        const rs = charm.createCharm({ userName, type, value })
        if (rs.charm) {
          io.to(defaultRoom).emit('charm', rs.charm)
        }
      })

      socket.on('disconnect', async () => {
        const ids = await io.in(defaultRoom).allSockets();
        if (!ids.size) {
          game.removeDealer()
        }
      });
    } catch (err) {
      console.log('io connection err', err)
    }

  });
}


module.exports = {
  io,
  init,
  updateGame,
  updateAllPlayer,
  publishPlayerAction,
  notifyToAllPlayer,
}
