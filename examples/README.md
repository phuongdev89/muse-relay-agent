# Reproducible 40-Second Acceptance Sample

This directory contains the reference brief, 5-scene storyboard fixture, and runnable end-to-end script that produces a complete 40-second Desk workspace (`project.json`, `refs/`, `storyboard/`, `assets/`, `audio/`, `edit/`, `exports/final.mp4`, and `exports/qa-report.json`) using the stateful Mock Gateway.

## Files

- `brief-40s.md` — Acceptance brief and checklist for the 40-second *Lantern Valley* short.
- `scenes-40s.json` — 5-scene × 8-second storyboard input for `desk plan --scenes-file`.
- `run-acceptance-demo.sh` — Reproducible end-to-end script executing every CLI stage from `config set` to `export`.

## Prerequisites

- Node.js `>= 22.0.0`
- `ffmpeg` and `ffprobe` on `PATH`
- Built CLI (`npm run build`)

## Run the Acceptance Demo

```bash
npm run build
bash examples/run-acceptance-demo.sh
```

By default, the script writes the generated workspace to `/tmp/muse-desk-acceptance-40s/workspace`. Pass a custom output directory as the first argument if you want to keep it elsewhere:

```bash
bash examples/run-acceptance-demo.sh ./my-acceptance-run
```

## Inspecting the Generated Workspace

After the script finishes:

```bash
ls -la /tmp/muse-desk-acceptance-40s/workspace
cat /tmp/muse-desk-acceptance-40s/workspace/exports/qa-report.json
ffprobe -v error -show_format -show_streams /tmp/muse-desk-acceptance-40s/workspace/exports/final.mp4
```

What you should observe:
- **15 completed jobs** (5 scenes × `start`, `end`, `video`) tracked in `project.json`.
- **Verified scene outputs** in `assets/scene-1/` through `assets/scene-5/`.
- **Group messages** showing `wokenAgents: ["agent-visual-01"]` for the `--mention "Visual Agent"` call and `wokenAgents: []` for the non-mention note.
- **`exports/qa-report.json`** with `"passed": true`, `"targetDurationSeconds": 40`, `"actualDurationSeconds": 40`, and valid `h264`, `aac`, and `mov_text` streams.
