# 40-Second Acceptance Brief — Lantern Valley

- **Title:** Lantern Valley
- **Topic:** A small paper lantern spirit guides a lost young red fox home through misty bamboo hills
- **Summary:** 40-second animated short across 5 sequential 8-second scenes with consistent character design, warm amber lantern glow, and synchronized audio and subtitles.
- **Target Duration:** 40 seconds (`5 x 8s` when `8` is supported in `/capabilities`)
- **Aspect Ratio:** `16:9`
- **Style:** Stylized 3D animation
- **Reference Assets:** `ref-fox.png` (generated during the demo script into the workspace `refs/` directory)
- **Acceptance Criteria:**
  1. `desk capabilities` confirms `video.enabled === true` and `8` in `video.supported_durations_seconds`.
  2. `desk init` creates the local workspace (`project.json`, `refs/`, `storyboard/`, `assets/`, `audio/`, `edit/`, `exports/`) and registers a remote project (`orchestrator: "desk"`) plus optional group room.
  3. `desk plan` syncs `storyboard_revision >= 1` and writes `storyboard/script.md`, `storyboard/characters.md`, and `storyboard/storyboard.json`.
  4. `desk resume` dispatches and completes all 5 scenes (`start`, `end`, `video` when `supports_start_end_frames=true`), downloading and SHA-256/header/ffprobe-verifying all clips into `assets/scene-*/`.
  5. `desk group send` verifies mention routing (`--mention "Visual Agent"` wakes only that agent; omitting `--mention` writes to history with `wokenAgents: []`).
  6. `desk export` produces `exports/final.mp4` and `exports/qa-report.json` with `qaReport.passed === true`, valid video + audio + subtitle streams, duration `40s ± 1 frame`, and uploads the final asset to Relay.
