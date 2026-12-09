import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function runDeskWrapper(
  deskBin: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform === "win32") {
    return execFileAsync("cmd.exe", ["/c", deskBin, ...args], options);
  }
  return execFileAsync(deskBin, args, options);
}

test("symlinked dist/cli.js executes CLI commands properly", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX symlink test skipped on Windows without Developer Mode");
    return;
  }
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
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Windows .cmd wrapper created by bootstrap executes dist/cli.js in custom dir with spaces", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows .cmd wrapper test only runs on win32");
    return;
  }
  const bashBin = "C:\\Program Files\\Git\\bin\\bash.exe";
  if (!existsSync(bashBin)) {
    t.skip("Git Bash not found at C:\\Program Files\\Git\\bin\\bash.exe");
    return;
  }
  const tmp = await makeTempDir("desk win space ");
  try {
    const originDir = path.join(tmp, "origin");
    const homeDir = path.join(tmp, "home dir");
    const customHome = path.join(tmp, "custom desk home");
    const customBin = path.join(tmp, "custom bin dir");
    const copiedSkillDir = path.join(tmp, "copied skill", "muse-desk");

    await mkdir(originDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await mkdir(customBin, { recursive: true });

    for (const entry of ["package.json", "package-lock.json", "tsconfig.json", "src", "skills"]) {
      await cp(path.resolve(entry), path.join(originDir, entry), { recursive: true });
    }
    await execFileAsync("git", ["init", "-q"], { cwd: originDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: originDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: originDir });
    await execFileAsync("git", ["add", "."], { cwd: originDir });
    await execFileAsync("git", ["commit", "-qm", "init"], { cwd: originDir });
    await cp(path.resolve("skills/muse-desk"), copiedSkillDir, { recursive: true });

    const bootstrapScript = path.join(copiedSkillDir, "scripts", "bootstrap.sh");
    const env = {
      ...process.env,
      HOME: homeDir,
      MUSE_DESK_HOME: customHome,
      MUSE_DESK_BIN_DIR: customBin,
      MUSE_DESK_REPO_URL: originDir,
      MUSE_DESK_SKIP_NPM_LINK: "1",
      PATH: `${customBin}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    const res = await execFileAsync(bashBin, [bootstrapScript, "--gateway", "mock"], { env });
    const parsed = JSON.parse(res.stdout) as { ok: boolean; deskBin: string; pathReady: boolean };
    assert.equal(parsed.ok, true);
    assert.equal(path.basename(parsed.deskBin), "muse-desk.cmd");
    assert.equal(parsed.pathReady, true);

    const helpRes = await runDeskWrapper(parsed.deskBin, ["--help"], { env });
    const parsedHelp = JSON.parse(helpRes.stdout) as { ok: boolean; command: string; name: string };
    assert.equal(parsedHelp.ok, true);
    assert.equal(parsedHelp.command, "help");
    assert.equal(parsedHelp.name, "muse-desk");

    const capRes = await runDeskWrapper(parsed.deskBin, ["capabilities", "--gateway", "mock"], { env });
    const parsedCap = JSON.parse(capRes.stdout) as { ok: boolean; command: string };
    assert.equal(parsedCap.ok, true);
    assert.equal(parsedCap.command, "capabilities");
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("copied muse-desk skill bootstraps repo, CLI, and single 0600 config.yaml (or .env) in fresh HOME", async (t) => {
  const bashBin =
    process.platform === "win32"
      ? "C:\\Program Files\\Git\\bin\\bash.exe"
      : "bash";
  if (process.platform === "win32" && !existsSync(bashBin)) {
    t.skip("Git Bash not found at C:\\Program Files\\Git\\bin\\bash.exe");
    return;
  }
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
      MUSE_DESK_HOME: path.join(homeDir, "desk-install"),
      MUSE_DESK_BIN_DIR: path.join(homeDir, "desk-bin"),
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
    const firstRun = await execFileAsync(bashBin, [bootstrapScript], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const firstJson = JSON.parse(firstRun.stdout) as Record<string, unknown>;

    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.command, "bootstrap");
    assert.equal(firstJson.installedNow, true);
    assert.equal(firstJson.updateStatus, "current");
    assert.match(String(firstJson.commit), /^[a-f0-9]{40}$/);
    assert.ok(Number.isFinite(Date.parse(String(firstJson.commitDate))));
    assert.equal(firstJson.releaseDate, null);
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
      if (process.platform !== "win32") {
        assert.equal(cfgStat.mode & 0o777, 0o600);
      }
    }

    const wsStat = await stat(String(firstJson.defaultWorkspaceDir));
    assert.equal(wsStat.isDirectory(), true);

    const installedRepo = String(firstJson.repoDir);
    const originPkgPath = path.join(originDir, "package.json");
    const originPkg = JSON.parse(await readFile(originPkgPath, "utf8"));
    originPkg.version = "9.9.9";
    await writeFile(originPkgPath, JSON.stringify(originPkg));
    await execFileAsync("git", ["add", "package.json"], { cwd: originDir });
    await execFileAsync("git", ["commit", "-qm", "Update Desk"], { cwd: originDir });
    await execFileAsync("git", ["tag", "-am", "Desk release", "v9.9.9"], { cwd: originDir });
    const { stdout: nextCommit } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: originDir });

    // 2. Simulate user filling relayUrl + token in that ONE config.yaml -> re-run bootstrap reports ready
    const existingYaml = await readFile(cfgPath, "utf8");
    const updatedYaml = existingYaml
      .replace("relayUrl: http://localhost:8787", "relayUrl: https://relay.example.com")
      .replace('token: ""', "token: sk-desk-test_token_123456");
    await writeFile(cfgPath, updatedYaml, { encoding: "utf8", mode: 0o600 });

    const secondRun = await execFileAsync(bashBin, [bootstrapScript], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const secondJson = JSON.parse(secondRun.stdout) as Record<string, unknown>;
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.installedNow, false);
    assert.equal(secondJson.updatedNow, true);
    assert.equal(secondJson.updateStatus, "updated");
    assert.equal(secondJson.version, "9.9.9");
    assert.equal(secondJson.commit, nextCommit.trim());
    assert.equal(secondJson.releaseTag, "v9.9.9");
    assert.ok(Number.isFinite(Date.parse(String(secondJson.releaseDate))));
    const builtRevision = await readFile(path.join(installedRepo, "dist", ".desk-build-revision"), "utf8");
    assert.equal(builtRevision.trim(), nextCommit.trim());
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

    const envRun = await execFileAsync(bashBin, [bootstrapScript], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const envJson = JSON.parse(envRun.stdout) as Record<string, unknown>;
    assert.equal(envJson.ok, true);
    assert.equal(envJson.updatedNow, false);
    assert.equal(envJson.updateStatus, "current");
    assert.equal(envJson.relayUrl, "http://127.0.0.1:9999");
    assert.equal(envJson.hasToken, true);
    assert.equal(envJson.needsCredential, false);

    // 4. Switching to mock mode via bootstrap.sh works end-to-end with bootstrapped deskBin
    const mockRun = await execFileAsync(bashBin, [bootstrapScript, "--gateway", "mock"], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const mockJson = JSON.parse(mockRun.stdout) as Record<string, unknown>;
    assert.equal(mockJson.ok, true);
    assert.equal(mockJson.gatewayMode, "mock");
    assert.equal(mockJson.needsCredential, false);

    const capRun = await runDeskWrapper(String(mockJson.deskBin), ["capabilities"], {
      cwd: homeDir,
      env: bootstrapEnv,
    });
    const capJson = JSON.parse(capRun.stdout) as { ok: boolean; capabilities: { video: { enabled: boolean } } };
    assert.equal(capJson.ok, true);
    assert.equal(capJson.capabilities.video.enabled, true);

    const installedPkgPath = path.join(installedRepo, "package.json");
    await writeFile(installedPkgPath, JSON.stringify({ ...originPkg, version: "9.9.10-local" }));
    await writeFile(originPkgPath, JSON.stringify({ ...originPkg, version: "9.9.10" }));
    await execFileAsync("git", ["add", "package.json"], { cwd: originDir });
    await execFileAsync("git", ["commit", "-qm", "Publish another update"], { cwd: originDir });

    await assert.rejects(
      execFileAsync(bashBin, [bootstrapScript], { cwd: homeDir, env: bootstrapEnv }),
      (error: unknown) => {
        const { stdout } = error as { stdout: string };
        const blockedUpdate = JSON.parse(stdout);
        return blockedUpdate.ok === false && blockedUpdate.error.code === "update_blocked";
      },
    );
    assert.equal(JSON.parse(await readFile(installedPkgPath, "utf8")).version, "9.9.10-local");
    assert.equal((await readFile(path.join(installedRepo, "dist", ".desk-build-revision"), "utf8")).trim(), nextCommit.trim());
  } catch (error) {
    if (error instanceof Error && "stdout" in error && typeof error.stdout === "string") {
      error.message += `\nBootstrap output: ${error.stdout}`;
    }
    throw error;
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
