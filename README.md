# ToolNet Zalo Hub

Backend REST API chạy trên port `3105`. Giao diện preview V2 trên port `3106` được triển khai riêng.

Database sử dụng SDK chính thức `@libsql/client`, cố định phiên bản `0.18.0`. Cấu hình trong `.env` theo `.env.example`; Docker Compose tự nạp file này. Giữ nguyên `ADMIN_API_KEY` và `SESSION_ENCRYPTION_KEY` hiện có khi nâng cấp để tiếp tục dùng khóa quản trị và giải mã các session cũ.

## Chuyển dữ liệu SQLite sang Turso

Sao lưu mã nguồn, Docker image hiện tại và thư mục `data` trước khi triển khai. Dừng backend cũ trước khi sao lưu `data` và chạy migration để không phát sinh thay đổi trong lúc chuyển dữ liệu.

```sh
docker compose build zalo-hub
docker compose stop zalo-hub
# Sao lưu thư mục data tại đây, khi backend đã dừng.
docker compose run --rm --no-deps -T zalo-hub npm run migrate:turso
docker compose up -d --no-build --force-recreate zalo-hub
curl -fsS http://127.0.0.1:3105/v1/health
```

Migration chỉ ghi vào hai bảng Turso đang trống. Tài khoản và API Key được sao chép trong một transaction; từng trường được đối chiếu trước khi commit, bao gồm session mã hóa, hash API Key, quyền, trạng thái và thời gian tạo. Nếu phát hiện khác biệt, toàn bộ transaction được rollback. SQLite gốc được mở chỉ đọc và giữ lại để khôi phục. Không chạy lại migration sau khi Turso đã có dữ liệu. Nếu cần rollback backend sau khi migration đã commit, giữ nguyên dữ liệu trên Turso để xử lý tiếp.

Khi chạy trực tiếp trên VPS, nạp `.env` bằng Node và chỉ rõ thư mục SQLite:

```sh
npm ci
DATA_DIR=./data node --env-file=.env src/migrate-turso.js
node --env-file=.env src/server.js
```

Health check thực hiện truy vấn Turso thật và trả về `database: "turso"` khi thành công. REST API giữ nguyên các endpoint và cơ chế cấp quyền hiện có. Runtime không sử dụng SQLite cục bộ; `node:sqlite` chỉ dùng để đọc database cũ trong migration.

## Kiểm tra

```sh
npm test
```

Các bài kiểm tra sử dụng SDK libSQL với database trong RAM, không truy cập Turso triển khai. Kiểm tra migration, giải mã session cũ, xác thực khóa cũ, quyền truy cập, tạo/thu hồi khóa, tạm dừng/xóa tài khoản và các thao tác bất đồng bộ đồng thời.
