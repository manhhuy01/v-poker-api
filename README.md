# v-poker-api

API và socket server của V-POKER (Express + Socket.IO + Postgres).

## Biến môi trường

| Biến | Bắt buộc | Ý nghĩa |
|---|---|---|
| `TOKEN_SECRET` | Có | Khoá tạo và đọc token đăng nhập, tối thiểu 32 ký tự. Thiếu thì server không khởi động. |
| `DATABASE_URL` | Có, hoặc 5 biến `DB_*` | Chuỗi kết nối Postgres. |
| `DB_USER`, `DB_HOST`, `DB_DATABASE`, `DB_PASSWORD`, `DB_PORT` | Khi không có `DATABASE_URL` | Cấu hình Postgres rời. |
| `DB_POOL_MAX` | Không | Số kết nối DB tối đa, mặc định 5. |
| `PORT` | Không | Cổng HTTP, mặc định 7001. |

Tạo `TOKEN_SECRET` bằng `openssl rand -hex 32`. Đặt biến này trên server **trước khi deploy**,
mỗi môi trường một giá trị, không commit vào repo. Đổi giá trị thì mọi người phải đăng nhập lại.

## Chạy local

```sh
yarn install
TOKEN_SECRET=$(openssl rand -hex 32) DATABASE_URL='postgres://...' yarn dev
yarn test
```
