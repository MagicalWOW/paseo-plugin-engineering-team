import assert from "node:assert/strict";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import { listProjectSummaries } from "../server/project-summaries.ts";
import { readProjectTeam, writeProjectTeam } from "../server/storage.ts";
import { listProjectSummariesRpc } from "../shared/rpc.ts";
import { ProjectTeamSummarySchema } from "../shared/types.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
} from "./helpers/mock-paseo.mjs";

const SUMMARY_KEYS = ["assignedCount", "defaultSlug", "projectId", "projectPath", "status"];

test("listProjectSummaries and project_engineers.list_summaries return empty array when no projects are registered", async () => {
  const env = await createTempEnv("paseo-engineers-summaries-empty-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const mock = createMockPaseo({ projects: [] });
    assert.deepEqual(await listProjectSummaries(mock.paseo), []);

    const rpcResult = await server.invokeRpc(listProjectSummariesRpc, {}, { paseo: mock.paseo });
    assert.deepEqual(listProjectSummariesRpc.output.parse(rpcResult), { summaries: [] });
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("project_engineers.list_summaries handles ok/invalid/unavailable states, isolates errors, preserves order, and never leaks instructions", async () => {
  const env = await createTempEnv("paseo-engineers-summaries-all-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const missingDir = path.join(env.root, "does-not-exist");
    const okDefaultDir = path.join(env.root, "proj-ok-default");
    const badJsonDir = path.join(env.root, "proj-bad-json");
    const noConfigDir = path.join(env.root, "proj-no-config");
    const symlinkDotPaseoDir = path.join(env.root, "proj-symlink-dotpaseo");
    const externalDir = path.join(env.root, "external-paseo");
    const fileRootPath = path.join(env.root, "not-a-directory.txt");
    const okNoDefaultDir = path.join(env.root, "proj-ok-nodefault");
    const badSchemaDir = path.join(env.root, "proj-bad-schema");
    const symlinkRootPath = path.join(env.root, "proj-symlink-root");

    await Promise.all([
      mkdir(okDefaultDir, { recursive: true }),
      mkdir(path.join(badJsonDir, ".paseo"), { recursive: true }),
      mkdir(noConfigDir, { recursive: true }),
      mkdir(symlinkDotPaseoDir, { recursive: true }),
      mkdir(externalDir, { recursive: true }),
      mkdir(okNoDefaultDir, { recursive: true }),
      mkdir(path.join(badSchemaDir, ".paseo"), { recursive: true }),
    ]);

    await writeProjectTeam(okDefaultDir, {
      version: 1,
      engineers: {
        alpha: { instructions: "SECRET_INSTRUCTIONS_DO_NOT_LEAK_1", default: true },
        beta: { instructions: "Beta private notes" },
      },
    });
    await writeFile(path.join(badJsonDir, ".paseo", "engineers.json"), "{ not valid json", "utf8");
    await symlink(externalDir, path.join(symlinkDotPaseoDir, ".paseo"));
    await writeFile(fileRootPath, "plain file", "utf8");
    await writeProjectTeam(okNoDefaultDir, {
      version: 1,
      engineers: {
        gamma: { instructions: "SECRET_INSTRUCTIONS_DO_NOT_LEAK_2" },
      },
    });
    await writeFile(
      path.join(badSchemaDir, ".paseo", "engineers.json"),
      '{"version":2,"engineers":{}}',
      "utf8",
    );
    await symlink(okDefaultDir, symlinkRootPath);

    const projects = [
      { projectId: "prj_missing", projectDisplayName: "Missing", projectRootPath: missingDir },
      { projectId: "prj_ok_default", projectDisplayName: "OkDefault", projectRootPath: okDefaultDir },
      { projectId: "prj_bad_json", projectDisplayName: "BadJson", projectRootPath: badJsonDir },
      { projectId: "prj_no_config", projectDisplayName: "NoConfig", projectRootPath: noConfigDir },
      {
        projectId: "prj_symlink_dotpaseo",
        projectDisplayName: "SymlinkDotPaseo",
        projectRootPath: symlinkDotPaseoDir,
      },
      { projectId: "prj_file_root", projectDisplayName: "FileRoot", projectRootPath: fileRootPath },
      {
        projectId: "prj_ok_nodefault",
        projectDisplayName: "OkNoDefault",
        projectRootPath: okNoDefaultDir,
      },
      { projectId: "prj_bad_schema", projectDisplayName: "BadSchema", projectRootPath: badSchemaDir },
      { projectId: "prj_empty_path", projectDisplayName: "EmptyPath", projectRootPath: "   " },
      { projectId: "prj_symlink_root", projectDisplayName: "SymlinkRoot", projectRootPath: symlinkRootPath },
    ];

    const expected = [
      {
        projectId: "prj_missing",
        projectPath: missingDir,
        assignedCount: null,
        defaultSlug: null,
        status: "unavailable",
      },
      {
        projectId: "prj_ok_default",
        projectPath: okDefaultDir,
        assignedCount: 2,
        defaultSlug: "alpha",
        status: "ok",
      },
      {
        projectId: "prj_bad_json",
        projectPath: badJsonDir,
        assignedCount: null,
        defaultSlug: null,
        status: "invalid",
      },
      {
        projectId: "prj_no_config",
        projectPath: noConfigDir,
        assignedCount: 0,
        defaultSlug: null,
        status: "ok",
      },
      {
        projectId: "prj_symlink_dotpaseo",
        projectPath: symlinkDotPaseoDir,
        assignedCount: null,
        defaultSlug: null,
        status: "invalid",
      },
      {
        projectId: "prj_file_root",
        projectPath: fileRootPath,
        assignedCount: null,
        defaultSlug: null,
        status: "unavailable",
      },
      {
        projectId: "prj_ok_nodefault",
        projectPath: okNoDefaultDir,
        assignedCount: 1,
        defaultSlug: null,
        status: "ok",
      },
      {
        projectId: "prj_bad_schema",
        projectPath: badSchemaDir,
        assignedCount: null,
        defaultSlug: null,
        status: "invalid",
      },
      {
        projectId: "prj_empty_path",
        projectPath: "   ",
        assignedCount: null,
        defaultSlug: null,
        status: "unavailable",
      },
      {
        projectId: "prj_symlink_root",
        projectPath: symlinkRootPath,
        assignedCount: 2,
        defaultSlug: "alpha",
        status: "ok",
      },
    ];

    const mock = createMockPaseo({ projects });

    const directDefault = await captureConsoleErrors(() => listProjectSummaries(mock.paseo));
    assert.deepEqual(directDefault.result, expected);
    assert.equal(directDefault.errors.length, 2);

    const directLimited = await captureConsoleErrors(() =>
      listProjectSummaries(mock.paseo, { concurrency: 2 }),
    );
    assert.deepEqual(directLimited.result, expected);
    assert.equal(directLimited.errors.length, 2);

    const directNan = await captureConsoleErrors(() =>
      listProjectSummaries(mock.paseo, { concurrency: Number.NaN }),
    );
    assert.deepEqual(directNan.result, expected);
    assert.equal(directNan.errors.length, 2);

    const directZero = await captureConsoleErrors(() =>
      listProjectSummaries(mock.paseo, { concurrency: 0 }),
    );
    assert.deepEqual(directZero.result, expected);
    assert.equal(directZero.errors.length, 2);

    const rpcCapture = await captureConsoleErrors(() =>
      server.invokeRpc(listProjectSummariesRpc, {}, { paseo: mock.paseo }),
    );
    const parsedOutput = listProjectSummariesRpc.output.parse(rpcCapture.result);
    assert.deepEqual(parsedOutput.summaries, expected);
    assert.equal(rpcCapture.errors.length, 2);

    for (const summary of parsedOutput.summaries) {
      ProjectTeamSummarySchema.parse(summary);
      assert.deepEqual(Object.keys(summary).sort(), SUMMARY_KEYS);
    }

    const serialized = JSON.stringify(parsedOutput);
    assert.equal(serialized.includes("SECRET_INSTRUCTIONS_DO_NOT_LEAK_1"), false);
    assert.equal(serialized.includes("SECRET_INSTRUCTIONS_DO_NOT_LEAK_2"), false);
    assert.equal(serialized.includes("instructions"), false);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("readProjectTeam throwOnIoError and listProjectSummaries classify EACCES as unavailable while directory engineers.json is invalid", async () => {
  const env = await createTempEnv("paseo-engineers-summaries-io-");
  let unreadableFile = null;

  try {
    const okDir = path.join(env.root, "proj-ok");
    const dirFileProj = path.join(env.root, "proj-dir-file");
    await mkdir(okDir, { recursive: true });
    await mkdir(path.join(dirFileProj, ".paseo", "engineers.json"), { recursive: true });
    await writeProjectTeam(okDir, {
      version: 1,
      engineers: { alpha: { instructions: "ok", default: true } },
    });

    const projects = [
      { projectId: "prj_ok", projectDisplayName: "Ok", projectRootPath: okDir },
      { projectId: "prj_dir_file", projectDisplayName: "DirFile", projectRootPath: dirFileProj },
    ];
    const expected = [
      {
        projectId: "prj_ok",
        projectPath: okDir,
        assignedCount: 1,
        defaultSlug: "alpha",
        status: "ok",
      },
      {
        projectId: "prj_dir_file",
        projectPath: dirFileProj,
        assignedCount: null,
        defaultSlug: null,
        status: "invalid",
      },
    ];

    const isNonRoot = typeof process.getuid === "function" && process.getuid() !== 0;
    if (isNonRoot) {
      const unreadableDir = path.join(env.root, "proj-unreadable");
      await mkdir(unreadableDir, { recursive: true });
      await writeProjectTeam(unreadableDir, {
        version: 1,
        engineers: { beta: { instructions: "hidden" } },
      });
      unreadableFile = path.join(unreadableDir, ".paseo", "engineers.json");
      await chmod(unreadableFile, 0o000);

      await assert.rejects(
        () => readProjectTeam(unreadableDir, undefined, { throwOnIoError: true }),
        (error) => error?.code === "EACCES",
      );

      const defaultRead = await captureConsoleErrors(() => readProjectTeam(unreadableDir));
      assert.equal(defaultRead.result.exists, true);
      assert.match(defaultRead.result.parseError ?? "", /EACCES|permission/i);
      assert.equal(defaultRead.errors.length, 1);

      projects.push({
        projectId: "prj_unreadable",
        projectDisplayName: "Unreadable",
        projectRootPath: unreadableDir,
      });
      expected.push({
        projectId: "prj_unreadable",
        projectPath: unreadableDir,
        assignedCount: null,
        defaultSlug: null,
        status: "unavailable",
      });
    }

    const mock = createMockPaseo({ projects });
    const summaries = await listProjectSummaries(mock.paseo);
    assert.deepEqual(summaries, expected);
  } finally {
    if (unreadableFile) {
      await chmod(unreadableFile, 0o644).catch(() => {});
    }
    await env.cleanup();
  }
});
