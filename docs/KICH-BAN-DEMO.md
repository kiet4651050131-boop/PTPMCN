# Kịch bản demo HRM

## Dữ liệu mẫu

Chạy `npm run seed:demo` khi các service đã chạy. Script có thể chạy lại nhiều lần và tạo:

- 40 nhân viên, 5 phòng ban, 3 nhóm chức danh.
- Dữ liệu chấm công trong 3 tháng 09, 10 và 11/2026.
- Đơn nghỉ phép, đơn tăng ca, bảng lương và kỳ lương mẫu.
- Tài khoản `demo01@hrm.local` đến `demo40@hrm.local` và `admin@hrm.local`, mật khẩu `Demo12345!`.

## Luồng trình diễn đề xuất

1. Đăng nhập tài khoản quản trị, mở Tổng quan để xem quy mô nhân sự và thống kê.
2. Mở Chấm công, chọn tháng 2026-10, lọc nhân viên và xuất CSV.
3. Mở Nghỉ phép/Tăng ca để duyệt đơn mẫu; kiểm tra thông báo sau khi có thay đổi.
4. Mở Bảng lương, chọn kỳ 2026-10 đã chốt để xem phiếu lương.
5. Mở Cảnh báo, rà soát thiếu check-out, vắng, đi muộn và tăng ca; đánh dấu cảnh báo đã xử lý.
6. Đăng nhập bằng tài khoản nhân viên, dùng nút Check-in/Check-out trên trang Chấm công và xác nhận trạng thái trong ngày được cập nhật.

## Lưu ý

- Không dùng mật khẩu demo trong môi trường thật.
- Nếu chạy seed lại trên dữ liệu đang sử dụng, các bản ghi cùng ID sẽ được cập nhật theo cơ chế migration của từng service.
- Chấm công trực tiếp bằng nút trên web; không cần cấp quyền camera hoặc cấu hình mạng văn phòng.
- TÃ i khoáº£n Admin demo: `admin@hrm.local`, máº­t kháº©u `Demo12345!`.
