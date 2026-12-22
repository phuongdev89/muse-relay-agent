# Bàn giao Muse Desk Agent qua Muse4AI

Ngày bàn giao: 22/12/2026. Nhánh Agent: `codex/desk-m4a-plan`. Baseline Agent trước khi triển khai: `00cf51f`. Relay triển khai Desk trực tiếp qua Muse4AI tại `164d9ee`; checkout Relay tại thời điểm bàn giao là `00920cc`.

## Đã triển khai

- Đồng bộ HTTP client với error body và capabilities của Relay, trả lỗi `missing_token` có cấu trúc. Giữ base path `/api/desk/v1` và token Desk.
- Plan, revise và scenes-file kiểm tra giới hạn thời lượng. Init và plan cảnh báo `start_end_frames_unsupported` khi Gateway thiếu khả năng khóa chính xác hai keyframe.
- Cập nhật OpenAPI, hướng dẫn CLI và Muse Desk skill cho Codex/Antigravity. Bootstrap trả `deskBin`; quy trình dùng capabilities trước khi chọn storyboard, tier và gửi job.
- Chuyển hai suite HTTP từ Helper sang fake Muse4AI qua HTTP. Bao phủ project mới, revision conflict, idempotency, khôi phục job qua restart Relay, retry, tải asset, review candidate, group và export FFmpeg với ffprobe cùng kiểm tra SHA-256.

## Bằng chứng và trạng thái

- Antigravity chạy `npm run typecheck && npm run build && npm test` trên vòng triển khai cuối và báo 103 đạt, 0 lỗi, 1 bỏ qua (`.cmd` chỉ chạy Windows). HTTP sử dụng Relay với Muse4AI giả lập.
- Codex độc lập chạy lại typecheck, build, test `desk-m4a-readiness.test.ts` qua `node --import tsx --test` và `git diff --check`; đều thành công. Chưa xác minh lại toàn bộ kết quả HTTP trong sandbox của Codex.
- Chưa có bằng chứng chạy Muse4AI Desktop thật hay export từ hai host thực tế. Không xác nhận hai repo đã đủ điều kiện phát hành.

## Việc tiếp theo

1. Đọc `AGENTS.md`, `docs/desk-m4a-agent-plan.vi.md`, tài liệu bàn giao này, `docs/cli-setup.md`, `skills/muse-desk/SKILL.md`, `contracts/desk-v1.openapi.yaml` và kế hoạch Relay `../muse-relay/docs/desk-m4a-relay-plan.vi.md`. Kiểm tra git status, commit hiện tại, build Relay và capabilities thực tế.
2. Bổ sung kiểm thử HTTP cho Frames. Suite `tests/relay-integration.test.ts` hiện khẳng định `supports_start_end_frames=false` và đi theo Ingredients; cần giữ ca kiểm tra chọn/gắn start → end và hành vi khi khóa chính xác hai keyframe không được hỗ trợ theo contract thực tế. Không giả định Gateway có khả năng này. Nếu yêu cầu Frames cần khả năng ngoài Gateway, kiểm chứng cảnh báo và điều kiện xử lý. Duy trì các assertion revision, idempotency, attach đúng scene, chọn candidate và export.
3. Bổ sung luồng bàn giao project đã tồn tại qua HTTP: quyền/takeover, đồng bộ workspace từ Relay, job đang chạy, khôi phục intent, heartbeat, đúng cảnh/asset, không nhân đôi job. Kiểm chứng pause/resume/stop và quyền tài nguyên theo phạm vi đã cấp.
4. Chạy lại build/typecheck/full test Agent với Relay build từ commit hiện tại và fake Muse4AI dựa trên `../muse-relay/scripts/desk-m4a-tests.mts`. Kiểm tra test suite thực sự chạy HTTP và lưu log. Ghi commit cả hai repo, phân biệt lỗi Agent và Relay.
5. Nghiệm thu thực tế trên Codex và Antigravity theo `bootstrap → capabilities → init hoặc sync → plan → resume → retry khi cần → export`. Dùng URL/token Desk từ credential store được hỗ trợ, project kiểm thử riêng, không ghi bí mật vào repo. Phối hợp với người dùng nếu môi trường Desktop, host hoặc token chưa được cấu hình. Kiểm tra ít nhất một lượt gián đoạn giữa job, xác nhận không trùng lượt, đối chiếu scene/candidate/asset với Canvas, ffprobe MP4 và lưu đường dẫn báo cáo/export.
6. Ghi kết quả từng host, phiên bản Relay/Agent đã kiểm chứng, test Windows nếu có và mọi lỗi còn lại. Cập nhật tài liệu/changelog khi có bằng chứng. Phát hành Relay trước theo kế hoạch, sau đó Agent theo cặp phiên bản được kiểm chứng.

## Prompt cho hội thoại mới

> Tiếp tục hoàn tất và nghiệm thu Desk M4A trong `/mnt/d/AI/muse-relay-agent`. Đọc `docs/desk-m4a-agent-handoff.vi.md`, `docs/desk-m4a-agent-plan.vi.md` và AGENTS.md trước khi làm. Kiểm tra commit Agent và Relay hiện tại. Hoàn thành các ca HTTP còn thiếu (Frames và bàn giao dự án cũ), chạy full test với Relay và Muse4AI giả lập, rồi nghiệm thu bootstrap đến export với Muse4AI Desktop thật trên Codex và Antigravity. Kiểm tra khôi phục giữa job, không nhân đôi job, đối chiếu Canvas và xác minh MP4 bằng ffprobe. Báo bằng chứng, commit, đường dẫn export và mọi điều kiện còn thiếu. Tiếp tục từ code đã có và ghi rõ kết quả kiểm chứng trên từng host.
