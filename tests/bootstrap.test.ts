import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

test("symlinked dist/cli.js executes CLI commands properly", async () => {
  const tmp = await makeTempDir("desk-symlink-");
  try {
    const linkPath = path.join(tmp, "desk");
    await symlink(path.resolve("dist/cli.js"), linkPath);
    const { stdout } = await execFileAsync(linkPath, ["--help"]);
    const parsed = JSON.parse(stdout) as { ok: boolean; command: string; name: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, "help");
    assert.equal(parsed.name, "muse-desk");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("copied muse-desk skill bootstraps repo, CLI, config, and 0600 credentials in fresh HOME", async () => {
  const tmp = await makeTempDir("desk-bootstrap-");
  try {
    const originDir = path.join(tmp, "origin");
    const homeDir = path.join(tmp, "home");
    const copiedSkillDir = path.join(tmp, "copied-skill", "muse-desk");

    await mkdir(originDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    // Create a local git repo from current committed/working files so clone works offline
    for (const entry of ["package.json", "package-lock.json", "tsconfig.json", "src", "skills"]) {
      await cp(path.resolve(entry), path.join(originDir, entry), { recursive: true });
    }
    await execFileAsync("git", ["init", "-q"], { cwd: originDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: originDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: originDir });
    await execFileAsync("git", ["add", "-A"], { cwd: originDir });
    await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: originDir });

    await cp(path.resolve("skills/muse-desk"), copiedSkillDir, { recursive: true });

    const bootstrapEnv: Record<string, string> = {
      ...process.env,
      HOME: homeDir,
      MUSE_DESK_REPO_URL: originDir,
      MUSE_DESK_SKIP_NPM_LINK: "1",
    };
    delete bootstrapEnv.MUSE_DESK_CONFIG;
    delete bootstrapEnv.MUSE_DESK_CREDENTIALS_FILE;
    delete bootstrapEnv.MUSE_DESK_TOKEN;
    delete bootstrapEnv.MUSE_DESK_RELAY_URL;
    delete bootstrapEnv.MUSE_DESK_GATEWAY_MODE;

    const bootstrapScript = path.join(copiedSkillDir, "scripts", "bootstrap.sh");

    // 1. Fresh machine run: clones, installs, builds, links, scaffolds config + 0600 credentials
    const firstRun = await execFileAsync("bash", [bootstrapScript], { env: bootstrapEnv });
    const firstJson = JSON.parse(firstRun.stdout) as Record<string, unknown>;

    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.command, "bootstrap");
    assert.equal(firstJson.installedNow, true);
    assert.equal(firstJson.gatewayMode, "http");
    assert.equal(firstJson.credentialSource, "file");
    assert.equal(firstJson.credentialsCreated, true);
    assert.equal(firstJson.credentialsPermissionsOk, true);
    assert.equal(firstJson.hasToken, false);
    assert.equal(firstJson.needsCredential, true);
    assert.equal(firstJson.ffmpeg, true);
    assert.equal(firstJson.ffprobe, true);

    const credPath = String(firstJson.credentialsPath);
    const credStat = await stat(credPath);
    if (process.platform !== "win32") {
      assert.equal(credStat.mode & 0o777, 0o600);
    }

    const wsStat = await stat(String(firstJson.defaultWorkspaceDir));
    assert.equal(wsStat.isDirectory(), true);

    // 2. Simulate user filling token in credentials.json -> re-run bootstrap reports ready
    await writeFile(
      credPath,
      JSON.stringify({ token: "desk_test_token_123456", updatedAt: new Date().toISOString() }, null, 2),
      { encoding: "utf8", mode: 0o600 },
    );

    const secondRun = await execFileAsync("bash", [bootstrapScript], { env: bootstrapEnv });
    const secondJson = JSON.parse(secondRun.stdout) as Record<string, unknown>;
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.installedNow, false);
    assert.equal(secondJson.hasToken, true);
    assert.equal(secondJson.needsCredential, false);

    // 3. Switching to mock mode via bootstrap.sh works end-to-end with bootstrapped deskBin
    const mockRun = await execFileAsync("bash", [bootstrapScript, "--gateway", "mock"], {
      env: bootstrapEnv,
    });
    const mockJson = JSON.parse(mockRun.stdout) as Record<string, unknown>;
    assert.equal(mockJson.ok, true);
    assert.equal(mockJson.gatewayMode, "mock");
    assert.equal(mockJson.needsCredential, false);

    const capRun = await execFileAsync(String(mockJson.deskBin), ["capabilities"], {
      env: bootstrapEnv,
    });
    const capJson = JSON.parse(capRun.stdout) as { ok: boolean; capabilities: { video: { enabled: boolean } } };
    assert.equal(capJson.ok, true);
    assert.equal(capJson.capabilities.video.enabled, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
