import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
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

test("copied muse-desk skill bootstraps repo, CLI, and single 0600 config.yaml (or .env) in fresh HOME", async () => {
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
    delete bootstrapEnv.MUSE_DESK_ENV_FILE;
    delete bootstrapEnv.MUSE_DESK_CREDENTIALS_FILE;
    delete bootstrapEnv.MUSE_DESK_TOKEN;
    delete bootstrapEnv.MUSE_DESK_RELAY_URL;
    delete bootstrapEnv.MUSE_DESK_GATEWAY_MODE;

    const bootstrapScript = path.join(copiedSkillDir, "scripts", "bootstrap.sh");

    // 1. Fresh machine run: clones, installs, builds, links, scaffolds single 0600 config.yaml
    const firstRun = await execFileAsync("bash", [bootstrapScript], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const firstJson = JSON.parse(firstRun.stdout) as Record<string, unknown>;

    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.command, "bootstrap");
    assert.equal(firstJson.installedNow, true);
    assert.equal(firstJson.gatewayMode, "http");
    assert.equal(firstJson.credentialSource, "auto");
    assert.equal(firstJson.configCreated, true);
    assert.equal(firstJson.configPermissionsOk, true);
    assert.equal(firstJson.hasToken, false);
    assert.equal(firstJson.needsCredential, true);
    assert.equal(firstJson.ffmpeg, true);
    assert.equal(firstJson.ffprobe, true);

    const cfgPath = String(firstJson.configPath);
    assert.equal(cfgPath.endsWith("config.yaml"), true);
    const cfgStat = await stat(cfgPath);
    if (process.platform !== "win32") {
      assert.equal(cfgStat.mode & 0o777, 0o600);
    }

    const wsStat = await stat(String(firstJson.defaultWorkspaceDir));
    assert.equal(wsStat.isDirectory(), true);

    // 2. Simulate user filling relayUrl + token in that ONE config.yaml -> re-run bootstrap reports ready
    const existingYaml = await readFile(cfgPath, "utf8");
    const updatedYaml = existingYaml
      .replace("relayUrl: http://localhost:8787", "relayUrl: https://relay.example.com")
      .replace('token: ""', "token: sk-desk-test_token_123456");
    await writeFile(cfgPath, updatedYaml, { encoding: "utf8", mode: 0o600 });

    const secondRun = await execFileAsync("bash", [bootstrapScript], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const secondJson = JSON.parse(secondRun.stdout) as Record<string, unknown>;
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.installedNow, false);
    assert.equal(secondJson.relayUrl, "https://relay.example.com");
    assert.equal(secondJson.hasToken, true);
    assert.equal(secondJson.needsCredential, false);
    assert.equal(secondJson.needsRelayUrl, false);

    // 3. Also verify single .env file works without touching config.yaml token
    const dotEnvPath = path.join(homeDir, ".config", "muse-desk", ".env");
    await writeFile(cfgPath, existingYaml, { encoding: "utf8", mode: 0o600 });
    await writeFile(
      dotEnvPath,
      "MUSE_DESK_RELAY_URL=http://127.0.0.1:9999\nMUSE_DESK_TOKEN=sk-desk-dotenv-token\n",
      { encoding: "utf8", mode: 0o600 },
    );

    const envRun = await execFileAsync("bash", [bootstrapScript], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const envJson = JSON.parse(envRun.stdout) as Record<string, unknown>;
    assert.equal(envJson.ok, true);
    assert.equal(envJson.relayUrl, "http://127.0.0.1:9999");
    assert.equal(envJson.hasToken, true);
    assert.equal(envJson.needsCredential, false);

    // 4. Switching to mock mode via bootstrap.sh works end-to-end with bootstrapped deskBin
    const mockRun = await execFileAsync("bash", [bootstrapScript, "--gateway", "mock"], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const mockJson = JSON.parse(mockRun.stdout) as Record<string, unknown>;
    assert.equal(mockJson.ok, true);
    assert.equal(mockJson.gatewayMode, "mock");
    assert.equal(mockJson.needsCredential, false);

    const capRun = await execFileAsync(String(mockJson.deskBin), ["capabilities"], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const capJson = JSON.parse(capRun.stdout) as { ok: boolean; capabilities: { video: { enabled: boolean } } };
    assert.equal(capJson.ok, true);
    assert.equal(capJson.capabilities.video.enabled, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
