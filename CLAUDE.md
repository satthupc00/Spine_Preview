# Quy tắc làm việc với repo này

Chủ repo (Mondiro) là artist, không phải lập trình viên. Trả lời bằng tiếng Việt, giải thích dễ hiểu.

## Hai bản app, chung 1 repo

- **Spine Preview** (bản khách): đứng ở **2.20.0**, là release `v2.20.0` (nhãn Latest). App của khách tự lên bản nào
  đang là Latest, nên **không tạo release thường nào nữa** và không xóa/sửa release `v2.20.0`.
  Chỉ phát hành lại khi Mondiro yêu cầu sửa lỗi nặng: tách nhánh từ tag `v2.20.0` (hỏi trước), không lấy code từ `main`.
- **Spine Preview Pro** (bản của Mondiro): là nhánh `main`, từ 3.0.0. GitHub Actions đăng vào 1 release duy nhất tag `pro`,
  luôn là Pre-release. Mọi yêu cầu sửa/thêm tính năng mặc định là cho bản Pro.
- Hai bản dùng chung `access/keys.json` và Firestore: đổi cấu trúc key phải để bản 2.20.0 vẫn đọc được.
  Key có `"pro": true` mới mở được bản Pro.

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
  App Pro đã cài sẽ tự cập nhật. Sau khi push, chờ build xong và báo kết quả.

## Bí mật

- Không ghi phím tắt mở bảng Admin vào bất kỳ file công khai nào (README, release notes, commit message).
  Repo đang để Public.
