import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { getDockerRunnerBundle } from "./docker-vitest-shim.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_DOCKER_IMAGE = "node:22-alpine";
export const DEFAULT_DOCKER_MEMORY = "512m";
export const DEFAULT_DOCKER_CPUS = "1";
export const DEFAULT_DOCKER_PIDS_LIMIT = 128;
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

export interface DockerAvailability {
  available: boolean;
  version?: string;
  error?: string;
}

export interface DockerTestRunOptions {
  repositoryPath: string;
  testRelativePath: string;
  testCode: string;
  overrideFiles?: Record<string, string>;
  image?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  timeoutMs?: number;
  withCoverage?: boolean;
  execFn?: (
    file: string,
    args: string[],
    options: { timeout?: number; encoding: "utf8"; maxBuffer?: number }
  ) => Promise<{ stdout: string; stderr: string }>;
}

export interface DockerTestRunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

function assertSafeContainerRelativePath(relPath: string): string {
  const normalized = normalizePosix(relPath);
  if (
    !normalized ||
    relPath.includes("\0") ||
    /^[a-zA-Z]:/.test(relPath) ||
    isAbsolute(relPath) ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(
      `Unsafe container mount path "${relPath}": must stay inside the workspace.`
    );
  }
  return normalized;
}

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Checks whether the Docker CLI and daemon are available on the host.
 */
export async function checkDockerAvailability(
  execFn: DockerTestRunOptions["execFn"] = execFileAsync
): Promise<DockerAvailability> {
  try {
    const { stdout } = await execFn(
      "docker",
      ["info", "--format", "{{.ServerVersion}}"],
      { timeout: 5_000, encoding: "utf8" }
    );
    return {
      available: true,
      version: stdout.trim() || undefined
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      error: `Docker is unavailable (${message}). Start Docker Desktop/daemon to execute AI-generated tests safely.`
    };
  }
}

export interface DockerArgsInput {
  repositoryPath: string;
  testRelativePath: string;
  stageDir?: string;
  stagedTestPath?: string;
  runnerDir?: string;
  containerName?: string;
  stagedOverrides?: Array<{ hostPath: string; containerRelPath: string }>;
  image?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  withCoverage?: boolean;
}

/**
 * Constructs strict `docker run` arguments: no network, CPU/memory/PID caps,
 * dropped Linux capabilities, and read-only repository mount.
 */
export function buildDockerRunArgs(input: DockerArgsInput): string[] {
  const repoAbs = resolve(input.repositoryPath);
  const testRel = assertSafeContainerRelativePath(input.testRelativePath);

  const args: string[] = [
    "run",
    "--rm",
    ...(input.containerName ? ["--name", input.containerName] : []),
    "--network",
    "none",
    "--cpus",
    input.cpus ?? DEFAULT_DOCKER_CPUS,
    "--memory",
    input.memory ?? DEFAULT_DOCKER_MEMORY,
    "--pids-limit",
    String(input.pidsLimit ?? DEFAULT_DOCKER_PIDS_LIMIT),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "-e",
    "HOME=/tmp",
    "-v",
    `${repoAbs}:/workspace:ro`
  ];

  if (input.stageDir) {
    for (const ov of input.stagedOverrides ?? []) {
      assertSafeContainerRelativePath(ov.containerRelPath);
    }
    args.push("-v", `${resolve(input.stageDir)}:/carrot-stage:ro`);
    args.push(
      "-w",
      "/workspace",
      input.image ?? DEFAULT_DOCKER_IMAGE,
      "node",
      "--no-warnings",
      "--import",
      "/carrot-stage/runner/register.mjs",
      "/carrot-stage/runner/run.mjs",
      testRel
    );
    return args;
  }

  if (input.stagedTestPath) {
    args.push("-v", `${resolve(input.stagedTestPath)}:/workspace/${testRel}:ro`);
  }

  if (input.runnerDir) {
    args.push("-v", `${resolve(input.runnerDir)}:/carrot-runner:ro`);
  }

  for (const ov of input.stagedOverrides ?? []) {
    const rel = assertSafeContainerRelativePath(ov.containerRelPath);
    args.push("-v", `${resolve(ov.hostPath)}:/workspace/${rel}:ro`);
  }

  args.push(
    "-w",
    "/workspace",
    input.image ?? DEFAULT_DOCKER_IMAGE,
    "node",
    "--no-warnings",
    "--import",
    "/carrot-runner/register.mjs",
    "/carrot-runner/run.mjs",
    testRel
  );

  return args;
}

/**
 * Executes AI-generated tests inside an isolated Docker container.
 * Generated code is NEVER executed directly on the host.
 */
export async function runTestsInDocker(
  options: DockerTestRunOptions
): Promise<DockerTestRunOutput> {
  if (!options.testCode.trim()) {
    throw new Error("Cannot execute empty test code in Docker.");
  }

  const testRel = assertSafeContainerRelativePath(options.testRelativePath);
  if (options.overrideFiles) {
    for (const relPath of Object.keys(options.overrideFiles)) {
      assertSafeContainerRelativePath(relPath);
    }
  }

  const execFn = options.execFn ?? execFileAsync;

  const dockerStatus = await checkDockerAvailability(execFn);
  if (!dockerStatus.available) {
    throw new Error(dockerStatus.error);
  }

  const stageDir = await mkdtemp(join(tmpdir(), "carrot-docker-stage-"));
  const overlayDir = join(stageDir, "overlay");
  const stagedTestPath = join(overlayDir, testRel);
  const runnerDir = join(stageDir, "runner");

  try {
    await mkdir(dirname(stagedTestPath), { recursive: true });
    await writeFile(stagedTestPath, options.testCode, "utf8");

    await mkdir(runnerDir, { recursive: true });
    const runnerBundle = getDockerRunnerBundle();
    for (const [filename, content] of Object.entries(runnerBundle)) {
      await writeFile(join(runnerDir, filename), content, "utf8");
    }

    const stagedOverrides: Array<{
      hostPath: string;
      containerRelPath: string;
    }> = [];

    if (options.overrideFiles) {
      for (const [relPath, content] of Object.entries(options.overrideFiles)) {
        const cleanRel = normalizePosix(relPath);
        const hostPath = join(overlayDir, cleanRel);
        await mkdir(dirname(hostPath), { recursive: true });
        await writeFile(hostPath, content, "utf8");
        stagedOverrides.push({ hostPath, containerRelPath: cleanRel });
      }
    }

    const containerName = `carrot-run-${randomUUID().slice(0, 12)}`;
    const args = buildDockerRunArgs({
      repositoryPath: options.repositoryPath,
      testRelativePath: testRel,
      stageDir,
      containerName,
      stagedOverrides,
      image: options.image,
      memory: options.memory,
      cpus: options.cpus,
      pidsLimit: options.pidsLimit,
      withCoverage: options.withCoverage
    });

    const startTime = Date.now();
    try {
      const { stdout, stderr } = await execFn("docker", args, {
        timeout: options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024
      });

      return {
        exitCode: 0,
        stdout,
        stderr,
        durationMs: Date.now() - startTime,
        timedOut: false
      };
    } catch (error) {
      const err = error as {
        code?: number | string;
        killed?: boolean;
        signal?: string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };

      const timedOut = Boolean(err.killed || err.signal === "SIGTERM");
      const exitCode = typeof err.code === "number" ? err.code : 1;

      if (timedOut) {
        await execFn("docker", ["rm", "-f", containerName], {
          timeout: 5_000,
          encoding: "utf8"
        }).catch(() => {});
      }

      return {
        exitCode,
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? err.message ?? "",
        durationMs: Date.now() - startTime,
        timedOut
      };
    }
  } finally {
    await rm(stageDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50
    });
  }
}
