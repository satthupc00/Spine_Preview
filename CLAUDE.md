# Quy tắc làm việc với repo này

Chủ repo (Mondiro) là artist, không phải lập trình viên. Trả lời bằng tiếng Việt, giải thích dễ hiểu.

## Phiên bản và phát hành

- **Làm xong là phát hành luôn, không cần hỏi:** tự nâng `version` trong `package.json`
  (sửa lỗi nhỏ: +0.0.1, tính năng mới: +0.1.0) và push lên `main`.
- **App không còn bảng thông báo cập nhật** (Mondiro yêu cầu): có bản mới thì chỉ hiện nút cập nhật ở header,
  không popup, không liệt kê thay đổi. Đừng thêm lại.
- Ghi chú trên trang Releases của GitHub vẫn lấy từ `release-notes.md` (tiêu đề `# v<version>` + các dòng bên dưới).
  Claude **tự viết** 1–3 dòng ngắn, tiếng Việt, mô tả thay đổi theo cách người dùng hiểu —
  không chép commit message. Nếu Mondiro có đưa note thì ghi đúng những dòng đó.
- **Thay đổi về key, giới hạn quyền/số máy, quyền Admin, mật khẩu, khóa app** → ghi chú chỉ ghi đúng
  1 dòng `Update Administrator`, không ghi chi tiết (các thay đổi khác cùng bản vẫn ghi bình thường).
- Đổi `version` (hoặc `release-notes.md`) rồi push lên `main` thì GitHub Actions sẽ tự build và phát hành.
  App đã cài sẽ tự cập nhật. Sau khi push, chờ build xong và báo kết quả.

## Bí mật

- Không ghi phím tắt mở bảng Admin vào bất kỳ file công khai nào (README, release notes, commit message).
  Repo đang để Public.
