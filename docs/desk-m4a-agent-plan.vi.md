# Kế hoạch Muse Desk CLI cho Codex và Antigravity

## Mục tiêu và phạm vi

Dùng cùng skill `muse-desk` và CLI từ Codex hoặc Antigravity để tạo hoặc tiếp tục dự án, tạo media, duyệt kết quả và xuất MP4. CLI kết nối Muse Relay qua `/api/desk/v1` bằng token Desk. Relay trực tiếp điều phối Muse4AI. Muse Relay Helper được loại bỏ hoàn toàn.

Cuộc hội thoại này triển khai `muse-relay-agent`. Kế hoạch server nằm trong repo bên cạnh tại `muse-relay/docs/desk-m4a-relay-plan.vi.md`. Có thể bắt đầu từ fixture và hợp đồng hiện có. Nghiệm thu HTTP chờ Relay cung cấp commit có route Desk và backend Muse4AI.

## Điểm xuất phát

Tại Agent `00cf51f`, CLI cố định base path `/api/desk/v1`. Relay `6dd0a38` mặc định trả `404 not_found` cho Desk API và `410 relay_helper_retired` cho cấp token. Hai bài test HTTP phụ thuộc worker giả nói giao thức Helper. Typecheck và 98 bài test khác đạt, một bài riêng Windows được bỏ qua trên Linux.

Đọc [AGENTS.md](../AGENTS.md), [hướng dẫn CLI](cli-setup.md), [skill Muse Desk](../skills/muse-desk/SKILL.md) và [OpenAPI Desk](../contracts/desk-v1.openapi.yaml). Đối chiếu API khi triển khai với tài liệu bàn giao của Relay.

## Công việc

1. **Đồng bộ hợp đồng và lỗi CLI.** Giữ URL Desk API, lệnh và manifest tương thích với workspace hiện có. Cập nhật `src/client/httpClient.ts`, DTOs, contract và fixtures theo hợp đồng Relay. Dùng mã lỗi để phân biệt token thiếu hoặc bị thu hồi, scope không đủ, Gateway chưa có Desk API, thiếu cấu hình Muse4AI, capability thiếu, hết slot, revision conflict và job có thể retry. Duy trì stdout là JSON có thể đọc bằng máy ở các đường lệnh hiện hỗ trợ, với tiến độ trên stderr. Giữ mock cho thử offline được yêu cầu.
2. **Dùng capabilities để lên kế hoạch.** Đọc khả năng trước khi chốt storyboard hoặc tier. Phân biệt hard limit với thời lượng được yêu cầu trong prompt. Chọn Ingredients/Frames theo hỗ trợ thực tế. Khi yêu cầu khớp chính xác hai keyframe mà Gateway chưa hỗ trợ, báo cảnh và điều kiện cần xử lý. Chỉ mời agent cộng tác hoặc mở group theo khả năng và quyền Gateway công bố.
3. **Giữ đúng vòng đời sản xuất.** Với workspace cũ, sync project, scene và job đang chạy từ Relay trước khi phát thêm. Giữ khóa idempotency cho thao tác đang dở. Retry có chủ đích tạo lượt mới theo hợp đồng và tránh nhân đôi job khi CLI bị ngắt. Kiểm tra heartbeat, lệnh tạm dừng/tiếp tục/dừng, revision, chọn candidate, attach đúng scene, tải output và xuất MP4 local. Đồng bộ thông tin trở lại Relay theo phạm vi quyền đã cấp.
4. **Cập nhật bootstrap, skill và hướng dẫn hai host.** Dùng `deskBin` do bootstrap trả về và tên lệnh thích hợp cho hệ điều hành. Thiết lập bằng URL Relay và token Desk qua cơ chế lưu được hỗ trợ. Các bước chuẩn là `bootstrap → capabilities → init hoặc sync → plan → resume → retry khi cần → export`. Ghi rõ yêu cầu phiên bản Relay/Agent sau khi nghiệm thu. Cập nhật `skills/muse-desk/`, `docs/cli-setup.md`, `docs/cli-reference.md` và changelog.
5. **Thay fixture Helper trong kiểm thử HTTP.** Chạy CLI với Relay thật và Muse4AI giả lập ở tầng HTTP. Thay phần claim/upload/submit của worker bằng giả lập trạng thái job, upload reference và tải asset theo hợp đồng Muse4AI phía Relay. Giữ các ca revision conflict, idempotent replay, restart, retry, duyệt candidate, phân trang group nếu được công bố, và export FFmpeg. Assertion tham chiếu `start → end` tại `tests/relay-integration.test.ts:647` đã lỗi trên baseline Relay `44415f8`. Xác định kỳ vọng cho Frames tường minh trước khi chỉnh test, giữ ca này để bắt lỗi hồi quy.

## Hợp đồng bàn giao giữa hai repo

- Relay sở hữu `/api/desk/v1`, cấp token, xác thực theo tài nguyên, phân bổ job và kết nối Muse4AI. CLI giữ Desk token và dùng định danh Relay khi đọc project, job hoặc asset.
- Giữ semantics session, revision và idempotency. Các khác biệt kiểu dữ liệu, status, mã lỗi và capabilities phải được chốt cùng Relay trước khi khóa contract.
- Relay cung cấp commit kiểm thử và cách chạy Muse4AI giả lập. Agent bàn giao commit CLI, OpenAPI/fixtures cập nhật, kết quả kiểm thử hai host và hướng dẫn sử dụng.
- Phát hành Relay trước. Phát hành Agent theo cặp phiên bản đã kiểm chứng. Những nhánh được test bằng fixture cần chạy lại với Relay thật trước khi xác nhận tích hợp.

## Nghiệm thu

- Build, typecheck và test Agent đạt. Các bài HTTP chạy với Relay không có Helper, trong đó có test luồng dự án mới và bàn giao dự án cũ.
- Codex và Antigravity mỗi host dùng skill từ bootstrap đến export, dùng cùng hợp đồng và cơ chế xác thực.
- Ngắt giữa job rồi mở lại workspace. CLI nhận trạng thái đã có và tiếp tục đúng cảnh, không tạo job trùng.
- Tải output và xác minh MP4 bằng ffprobe. Đối chiếu các cảnh, candidate và tệp đã chọn với Canvas.
- Ghi rõ kết quả nào chạy với Muse4AI giả lập và kết quả nào đã chạy với Desktop thật.

Đây là tài liệu bàn giao triển khai. Repo Agent không thực hiện migration SQLite của Relay.
