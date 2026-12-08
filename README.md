# Muse Relay Agent

Clone this repository, open it in Codex or Antigravity, and give the desktop agent a video brief. The [repository rules](AGENTS.md) point it to the [production workflow](skills/muse-desk/SKILL.md). The bundled bootstrap prepares the CLI from the checkout when needed.

```bash
git clone https://github.com/phuongdev89/muse-relay-agent.git
cd muse-relay-agent
```

Example brief:

> Produce a 40-second vertical video about a paper lantern guiding a fox home. Use `./productions/lantern-valley` as the workspace and deliver an MP4.

The workflow checks Gateway capabilities, plans the storyboard, tracks image and video jobs, assembles the footage, and verifies the export. The host needs Node.js 22+, npm, FFmpeg, and ffprobe. Live production also needs a Muse Relay URL and a locally configured Desk token. For an offline trial, ask the agent to use the mock Gateway.

- [Repository rules](AGENTS.md)
- [Production workflow](skills/muse-desk/SKILL.md)
- [Bundled creative production roles](skills/muse-desk/references/production-roles.md)
- [Gateway configuration and credentials](docs/configuration.md)
- [CLI installation, build, and manual usage](docs/cli-setup.md)
