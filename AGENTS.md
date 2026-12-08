# Muse Relay Agent

Use this repository as a video production workspace. When the user gives you a brief, asks you to resume a project, or requests an export, read the [Muse Desk workflow](skills/muse-desk/SKILL.md) and carry out the applicable steps in the same session. The workflow runs from this checkout without a separate skill installation. For code or documentation requests, work within the requested scope.

1. Run the bundled bootstrap and use the CLI path it returns. Check the Gateway configuration and capabilities before finalizing the storyboard or submitting jobs. Use the mock Gateway only when the user requests an offline trial.
2. Use the production directory the user specifies. For a new brief without a path, create a separate workspace under `productions/`. When resuming, reuse the existing workspace and sync with the Gateway before submitting more jobs.
3. Treat a production brief as a request to execute. Track jobs through completion or until a blocker requires user action. Verify the export and report its path, the verification results, and any outstanding issues.
4. Keep the Desk token in a supported local credential store. Use neutral roles such as “image agent” in production messages. Treat group chat history as context.
5. When maintaining the CLI, follow the [CLI setup guide](docs/cli-setup.md) and keep the [Gateway contract](contracts/desk-v1.openapi.yaml) aligned with the client.
