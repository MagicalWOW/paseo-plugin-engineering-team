import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  parseEngineerMarkdown,
  resolveProjectRoot,
  runCli,
  serializeEngineerMarkdown,
} from "../scripts/paseo-engineers.mjs";
import { createTempEnv } from "./helpers/mock-paseo.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(
  import.meta.dirname,
  "../scripts/paseo-engineers.mjs",
);

function invokeCli(argv, { engineersDir, cwd, env } = {}) {
  let stdout = "";
  let stderr = "";
  const code = runCli(argv, {
    engineersDir,
    cwd,
    env: env ?? {},
    stdout: {
      write(chunk) {
        stdout += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk);
      },
    },
  });
  return { code, stdout, stderr };
}

function runSubprocessWithStdin(args, { input, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

test("paseo-engineers CLI full CRUD, duplicate, guilds, and project lifecycle (in-process)", async () => {
  const env = await createTempEnv("paseo-engineers-cli-crud-");
  const { engineersDir, projectDir } = env;

  try {
    // 1. Empty list
    const empty = invokeCli(["list", "--json"], { engineersDir });
    assert.equal(empty.code, 0);
    assert.deepEqual(JSON.parse(empty.stdout), []);

    // 2. Create engineer
    const createdRes = invokeCli(
      [
        "create",
        "--name",
        "FrontendDev",
        "--guilds",
        "UX, FrontendDev, ux",
        "--goal",
        "Build fast, accessible UI: desktop & mobile",
        "--job-description",
        "Own React Native screens and state.\nMaintain design consistency.",
        "--when-to-call",
        "When building or fixing UI components.",
        "--what-not-to-do",
        "Do not change database migrations.",
        "--provider",
        "codex",
        "--model",
        "gpt-5.4",
        "--mode",
        "full-access",
        "--thinking",
        "high",
        "--provider-options",
        '{"fast_mode":true,"retries":2}',
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(createdRes.code, 0);
    const created = JSON.parse(createdRes.stdout);
    assert.equal(created.slug, "frontenddev");
    assert.deepEqual(created.guilds, ["UX", "FrontendDev"]);
    assert.deepEqual(created.providerOptions, { fast_mode: true, retries: 2 });

    const mdRaw = await readFile(path.join(engineersDir, "frontenddev.md"), "utf8");
    assert.equal(parseEngineerMarkdown(mdRaw, "frontenddev").goal, created.goal);

    // 3. Edit engineer profile toggle and guilds
    assert.equal(
      invokeCli(["edit", "frontenddev", "--add-guild", "QA", "--profile", "prof_fast", "--json"], {
        engineersDir,
      }).code,
      0,
    );
    const afterProfile = JSON.parse(invokeCli(["show", "frontenddev", "--json"], { engineersDir }).stdout);
    assert.equal(afterProfile.modelConfigMode, "profile");
    assert.equal(afterProfile.agentProfileId, "prof_fast");
    assert.deepEqual(afterProfile.guilds, ["UX", "FrontendDev", "QA"]);

    assert.equal(
      invokeCli(["edit", "frontenddev", "--clear-profile", "--remove-guild", "qa", "--json"], {
        engineersDir,
      }).code,
      0,
    );
    const afterClear = JSON.parse(invokeCli(["show", "frontenddev", "--json"], { engineersDir }).stdout);
    assert.equal(afterClear.modelConfigMode, "custom");
    assert.equal(afterClear.agentProfileId, "");
    assert.deepEqual(afterClear.guilds, ["UX", "FrontendDev"]);

    // 4. Duplicate defaults & named override
    const dup1 = JSON.parse(invokeCli(["duplicate", "frontenddev", "--json"], { engineersDir }).stdout);
    assert.equal(dup1.slug, "frontenddev-copy");
    assert.equal(dup1.name, "FrontendDev Copy");
    const dup2 = JSON.parse(invokeCli(["duplicate", "frontenddev", "--json"], { engineersDir }).stdout);
    assert.equal(dup2.slug, "frontenddev-copy-2");
    const dup3 = JSON.parse(
      invokeCli(
        ["duplicate", "frontenddev", "--name", "MobileDev", "--add-guild", "Mobile", "--goal", "Mobile UI.", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(dup3.slug, "mobiledev");
    assert.deepEqual(dup3.guilds, ["UX", "FrontendDev", "Mobile"]);

    // 5. Project assign, --default, set-instructions, set-default, unassign
    const a1 = JSON.parse(
      invokeCli(
        ["project", "assign", "frontenddev", "--project", projectDir, "--instructions", "UI rules", "--default", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(a1.default, true);

    const inst = JSON.parse(
      invokeCli(
        ["project", "set-instructions", "frontenddev", "--project", projectDir, "--instructions", "Updated", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(inst.default, true);

    invokeCli(["project", "assign", "mobiledev", "--project", projectDir, "--default", "--json"], {
      engineersDir,
    });
    const projList1 = JSON.parse(
      invokeCli(["project", "list", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal(projList1.engineers.find((e) => e.slug === "frontenddev").default, false);
    assert.equal(projList1.engineers.find((e) => e.slug === "mobiledev").default, true);

    assert.equal(
      JSON.parse(
        invokeCli(["project", "set-default", "frontenddev", "--project", projectDir, "--json"], {
          engineersDir,
        }).stdout,
      ).defaultSlug,
      "frontenddev",
    );
    assert.equal(
      JSON.parse(
        invokeCli(["project", "set-default", "--none", "--project", projectDir, "--json"], {
          engineersDir,
        }).stdout,
      ).defaultSlug,
      null,
    );

    const guilds = JSON.parse(invokeCli(["guilds", "--json"], { engineersDir }).stdout);
    assert.equal(guilds.length, 3);

    invokeCli(["project", "unassign", "frontenddev", "--project", projectDir, "--json"], { engineersDir });
    invokeCli(["delete", "frontenddev", "--json"], { engineersDir });
    assert.equal(existsSync(path.join(engineersDir, "frontenddev.md")), false);
  } finally {
    await env.cleanup();
  }
});

test("CLI reports exit code 1 on invalid flags, missing targets, and conflicting options", async () => {
  const env = await createTempEnv("paseo-engineers-cli-errors-");
  const { engineersDir, projectDir } = env;

  try {
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });

    const errorCases = [
      [["unknown-cmd"], /Unknown command/],
      [["list", "--bogus"], /Unknown option/],
      [["list", "--json=yes"], /does not accept a value/],
      [["list", "--guild"], /requires a value/],
      [["create"], /Missing required option: --name/],
      [["create", "--name", "Alpha"], /already exists/],
      [["create", "--name", "Bad", "--slug", "INVALID SLUG"], /Invalid slug/],
      [["show", "missing"], /not found/],
      [["edit", "missing"], /not found/],
      [["delete", "missing"], /not found/],
      [["duplicate", "missing"], /not found/],
      [["project", "nope"], /Unknown project subcommand/],
      [["project", "assign", "alpha", "--project", projectDir, "--default", "--no-default"], /Cannot pass both --default and --no-default/],
      [["project", "unassign", "alpha", "--project", projectDir], /not assigned/],
      [["project", "set-instructions", "alpha", "--project", projectDir], /Provide instructions/],
      [["project", "set-instructions", "alpha", "--project", projectDir, "--instructions", "Hi"], /not assigned/],
      [["project", "set-default", "alpha", "--project", projectDir], /not assigned/],
      [["project", "set-default", "--none", "alpha", "--project", projectDir], /Usage: paseo-engineers project set-default --none/],
    ];

    for (const [argv, pattern] of errorCases) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /^Error:/);
      assert.match(res.stderr, pattern);
    }
  } finally {
    await env.cleanup();
  }
});

test("edit --new-slug renames atomically and rejects collisions without clobbering files", async () => {
  const env = await createTempEnv("paseo-engineers-cli-rename-");
  const { engineersDir } = env;

  try {
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });
    invokeCli(["create", "--name", "Beta", "--provider", "codex"], { engineersDir });

    const collision = invokeCli(["edit", "alpha", "--new-slug", "beta"], { engineersDir });
    assert.equal(collision.code, 1);
    assert.match(collision.stderr, /target engineer already exists/);
    assert.equal(existsSync(path.join(engineersDir, "alpha.md")), true);
    assert.equal(existsSync(path.join(engineersDir, "beta.md")), true);

    const renamed = invokeCli(["edit", "alpha", "--new-slug", "alpha-v2", "--json"], { engineersDir });
    assert.equal(renamed.code, 0);
    assert.equal(JSON.parse(renamed.stdout).slug, "alpha-v2");
    assert.equal(existsSync(path.join(engineersDir, "alpha.md")), false);
    assert.equal(existsSync(path.join(engineersDir, "alpha-v2.md")), true);
    assert.equal(invokeCli(["show", "alpha-v2", "--json"], { engineersDir }).code, 0);
  } finally {
    await env.cleanup();
  }
});

test("duplicate honors --profile/--provider/--clear-profile mode precedence and --unset-option", async () => {
  const env = await createTempEnv("paseo-engineers-cli-dup-mode-");
  const { engineersDir } = env;

  try {
    invokeCli(
      [
        "create",
        "--name",
        "ProfileEng",
        "--profile",
        "prof_1",
        "--set-option",
        "fast_mode=true",
        "--set-option",
        "retries=2",
      ],
      { engineersDir },
    );
    const src = JSON.parse(invokeCli(["show", "profileeng", "--json"], { engineersDir }).stdout);
    assert.equal(src.modelConfigMode, "profile");

    // --provider alone switches to custom
    const customOnly = JSON.parse(
      invokeCli(["duplicate", "profileeng", "--slug", "dup-provider", "--provider", "codex", "--json"], {
        engineersDir,
      }).stdout,
    );
    assert.equal(customOnly.modelConfigMode, "custom");
    assert.equal(customOnly.provider, "codex");

    // --profile AND --provider together -> custom (matching create)
    const bothFlags = JSON.parse(
      invokeCli(
        [
          "duplicate",
          "profileeng",
          "--slug",
          "dup-both",
          "--profile",
          "prof_2",
          "--provider",
          "codex",
          "--unset-option",
          "fast_mode",
          "--json",
        ],
        { engineersDir },
      ).stdout,
    );
    assert.equal(bothFlags.modelConfigMode, "custom");
    assert.equal(bothFlags.agentProfileId, "prof_2");
    assert.equal(bothFlags.provider, "codex");
    assert.deepEqual(bothFlags.providerOptions, { retries: 2 });

    // --profile alone -> profile
    const profileOnly = JSON.parse(
      invokeCli(["duplicate", "profileeng", "--slug", "dup-profile", "--profile", "prof_2", "--json"], {
        engineersDir,
      }).stdout,
    );
    assert.equal(profileOnly.modelConfigMode, "profile");
    assert.equal(profileOnly.agentProfileId, "prof_2");

    // --clear-profile -> custom with cleared agentProfileId
    const cleared = JSON.parse(
      invokeCli(["duplicate", "profileeng", "--slug", "dup-clear", "--clear-profile", "--json"], {
        engineersDir,
      }).stdout,
    );
    assert.equal(cleared.modelConfigMode, "custom");
    assert.equal(cleared.agentProfileId, "");

    // edit --unset-option & invalid --provider-options / --set-option
    const edited = JSON.parse(
      invokeCli(
        ["edit", "profileeng", "--unset-option", "retries", "--set-option", "tag=@qa", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.deepEqual(edited.providerOptions, { fast_mode: true, tag: "@qa" });

    assert.equal(invokeCli(["edit", "profileeng", "--provider-options", "{bad"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "profileeng", "--provider-options", "[1]"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "profileeng", "--provider-options", '{"nested":{"a":1}}'], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "profileeng", "--set-option", "noequals"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "profileeng", "--set-option", "=val"], { engineersDir }).code, 1);

    // Original file remains uncorrupted
    const stillGood = JSON.parse(invokeCli(["show", "profileeng", "--json"], { engineersDir }).stdout);
    assert.deepEqual(stillGood.providerOptions, { fast_mode: true, tag: "@qa" });
  } finally {
    await env.cleanup();
  }
});

test("--set-option preserves literal # characters without YAML comment stripping", async () => {
  const env = await createTempEnv("paseo-engineers-cli-hash-opt-");
  const { engineersDir } = env;

  try {
    const createdRes = invokeCli(
      [
        "create",
        "--name",
        "HashOpts",
        "--provider",
        "codex",
        "--set-option",
        "tag=#urgent",
        "--set-option",
        "note=a #b",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(createdRes.code, 0, createdRes.stderr);
    assert.deepEqual(JSON.parse(createdRes.stdout).providerOptions, {
      note: "a #b",
      tag: "#urgent",
    });

    const shownAfterCreate = JSON.parse(
      invokeCli(["show", "hashopts", "--json"], { engineersDir }).stdout,
    );
    assert.deepEqual(shownAfterCreate.providerOptions, {
      note: "a #b",
      tag: "#urgent",
    });

    const editRes = invokeCli(
      ["edit", "hashopts", "--set-option", "extra=c #d", "--json"],
      { engineersDir },
    );
    assert.equal(editRes.code, 0, editRes.stderr);
    assert.deepEqual(JSON.parse(editRes.stdout).providerOptions, {
      extra: "c #d",
      note: "a #b",
      tag: "#urgent",
    });

    const shownAfterEdit = JSON.parse(
      invokeCli(["show", "hashopts", "--json"], { engineersDir }).stdout,
    );
    assert.deepEqual(shownAfterEdit.providerOptions, {
      extra: "c #d",
      note: "a #b",
      tag: "#urgent",
    });
  } finally {
    await env.cleanup();
  }
});

test("--*-file flags normalize CRLF, reject conflicts and missing files, and --allow-missing works", async () => {
  const env = await createTempEnv("paseo-engineers-cli-files-");
  const { root, engineersDir, projectDir } = env;

  try {
    const goalFile = path.join(root, "goal.txt");
    const descFile = path.join(root, "desc.txt");
    const callFile = path.join(root, "call.txt");
    const avoidFile = path.join(root, "avoid.txt");
    const instFile = path.join(root, "inst.txt");

    await writeFile(goalFile, "Goal line 1\r\nGoal line 2\r\n", "utf8");
    await writeFile(descFile, "Desc line\r\n", "utf8");
    await writeFile(callFile, "Call line\r\n", "utf8");
    await writeFile(avoidFile, "Avoid line\r\n", "utf8");
    await writeFile(instFile, "Inst 1\r\nInst 2\r\n", "utf8");

    const created = invokeCli(
      [
        "create",
        "--name",
        "FileEng",
        "--goal-file",
        goalFile,
        "--job-description-file",
        descFile,
        "--when-to-call-file",
        callFile,
        "--what-not-to-do-file",
        avoidFile,
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(created.code, 0);
    const parsed = JSON.parse(created.stdout);
    assert.equal(parsed.goal, "Goal line 1\nGoal line 2");
    assert.equal(parsed.jobDescription, "Desc line");
    assert.equal(parsed.whenToCall, "Call line");
    assert.equal(parsed.whatNotToDo, "Avoid line");

    // Conflict between inline and file flag
    assert.match(
      invokeCli(["edit", "fileeng", "--goal", "A", "--goal-file", goalFile], { engineersDir }).stderr,
      /Cannot pass both --goal and --goal-file/,
    );
    // Missing file
    assert.match(
      invokeCli(["edit", "fileeng", "--goal-file", path.join(root, "missing.txt")], { engineersDir }).stderr,
      /File not found/,
    );

    // --allow-missing check
    assert.equal(
      invokeCli(["project", "assign", "ghost", "--project", projectDir], { engineersDir }).code,
      1,
    );
    const assignedGhost = invokeCli(
      [
        "project",
        "assign",
        "ghost",
        "--project",
        projectDir,
        "--instructions-file",
        instFile,
        "--allow-missing",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(assignedGhost.code, 0);
    assert.equal(JSON.parse(assignedGhost.stdout).instructions, "Inst 1\nInst 2");

    const listed = JSON.parse(
      invokeCli(["project", "list", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal(listed.engineers[0].slug, "ghost");
    assert.equal(listed.engineers[0].exists, false);
  } finally {
    await env.cleanup();
  }
});

test("resolveProjectRoot discovers .git dir and .git worktree file, and malformed JSON blocks all project commands", async () => {
  const env = await createTempEnv("paseo-engineers-cli-git-");
  const { root, engineersDir } = env;

  try {
    const repoDir = path.join(root, "repo-dir");
    const nestedDir = path.join(repoDir, "packages", "app");
    const wtDir = path.join(root, "repo-wt");
    const wtNested = path.join(wtDir, "src");
    const plainDir = path.join(root, "plain");

    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    await mkdir(wtNested, { recursive: true });
    await writeFile(path.join(wtDir, ".git"), "gitdir: /tmp/fake\n", "utf8");
    await mkdir(plainDir, { recursive: true });

    assert.equal(resolveProjectRoot(undefined, nestedDir), repoDir);
    assert.equal(resolveProjectRoot(undefined, wtNested), wtDir);
    assert.equal(resolveProjectRoot("./sub", plainDir), path.join(plainDir, "sub"));
    assert.equal(resolveProjectRoot(undefined, plainDir), plainDir);

    // runCli without --project discovers repoDir from nestedDir
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });
    const assignRes = invokeCli(["project", "assign", "alpha", "--json"], {
      engineersDir,
      cwd: nestedDir,
    });
    assert.equal(assignRes.code, 0);
    assert.equal(JSON.parse(assignRes.stdout).projectPath, repoDir);
    assert.equal(existsSync(path.join(repoDir, ".paseo", "engineers.json")), true);

    // Malformed .paseo/engineers.json fails across all project subcommands without modifying the file
    const badFile = path.join(repoDir, ".paseo", "engineers.json");
    const badContent = "{ not valid json";
    await writeFile(badFile, badContent, "utf8");

    for (const argv of [
      ["project", "list", "--project", repoDir],
      ["project", "assign", "alpha", "--project", repoDir],
      ["project", "unassign", "alpha", "--project", repoDir],
      ["project", "set-instructions", "alpha", "--project", repoDir, "--instructions", "X"],
      ["project", "set-default", "alpha", "--project", repoDir],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /Failed to parse/);
    }
    assert.equal(await readFile(badFile, "utf8"), badContent);
  } finally {
    await env.cleanup();
  }
});

test("markdown serializer handles special YAML scalars round-trip", () => {
  const input = {
    slug: "qa-lead",
    name: "QA: Lead #1",
    guilds: ["QA", "Release: Ops"],
    goal: "Catch regressions early.",
    jobDescription: "Write tests.\n\nReview PRs.",
    successCriteria: "",
    whenToCall: "Before every deploy.",
    whatNotToDo: "Never skip failing checks.",
    modelConfigMode: "custom",
    agentProfileId: "",
    provider: "codex",
    model: "gpt-5.4",
    modeId: "read-only",
    thinkingOptionId: "high",
    providerOptions: { fast_mode: true, note: "a: b" },
  };
  assert.deepEqual(parseEngineerMarkdown(serializeEngineerMarkdown(input), "qa-lead"), input);
});

test("subprocess smoke: stdin '-' works for create and project set-instructions", async () => {
  const env = await createTempEnv("paseo-engineers-cli-sub-ok-");
  const subEnv = { PASEO_ENGINEERS_DIR: env.engineersDir };

  try {
    const createRes = await runSubprocessWithStdin(
      ["create", "--name", "StdinDev", "--goal-file", "-", "--provider", "codex", "--json"],
      { input: "Piped goal line 1\nPiped goal line 2\n", env: subEnv },
    );
    assert.equal(createRes.code, 0, createRes.stderr);
    assert.equal(JSON.parse(createRes.stdout).goal, "Piped goal line 1\nPiped goal line 2");

    await execFileAsync(
      process.execPath,
      [CLI_PATH, "project", "assign", "stdindev", "--project", env.projectDir],
      { env: { ...process.env, ...subEnv } },
    );

    const instRes = await runSubprocessWithStdin(
      ["project", "set-instructions", "stdindev", "--project", env.projectDir, "--instructions-file", "-", "--json"],
      { input: "Piped instructions\r\n", env: subEnv },
    );
    assert.equal(instRes.code, 0, instRes.stderr);
    assert.equal(JSON.parse(instRes.stdout).instructions, "Piped instructions");
  } finally {
    await env.cleanup();
  }
});

test("subprocess smoke: double stdin '-' fails cleanly with exit code 1", async () => {
  const env = await createTempEnv("paseo-engineers-cli-sub-err-");
  const subEnv = { PASEO_ENGINEERS_DIR: env.engineersDir };

  try {
    const res = await runSubprocessWithStdin(
      ["create", "--name", "DoubleStdin", "--goal-file", "-", "--job-description-file", "-"],
      { input: "data\n", env: subEnv },
    );
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Standard input \(-\) can only be used for one file flag/);
  } finally {
    await env.cleanup();
  }
});

test("CLI --success-criteria and --success-criteria-file lifecycle across create, show, edit, and duplicate", async () => {
  const env = await createTempEnv("paseo-engineers-cli-sc-");
  const { root, engineersDir } = env;

  try {
    const scFile = path.join(root, "sc.txt");
    const scUpdatedFile = path.join(root, "sc-updated.txt");
    const scDupFile = path.join(root, "sc-dup.txt");
    await writeFile(scFile, "First criterion\r\nSecond criterion\r\n", "utf8");
    await writeFile(scUpdatedFile, "Updated criterion 1\r\nUpdated criterion 2\r\n", "utf8");
    await writeFile(scDupFile, "Dup file criterion\r\n", "utf8");

    // 1. create with inline --success-criteria
    const createdInline = invokeCli(
      [
        "create",
        "--name",
        "CriteriaEng",
        "--job-description",
        "Own delivery.",
        "--success-criteria",
        "Line 1\nLine 2",
        "--when-to-call",
        "On release.",
        "--provider",
        "codex",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(createdInline.code, 0, createdInline.stderr);
    assert.equal(JSON.parse(createdInline.stdout).successCriteria, "Line 1\nLine 2");
    const mdInline = await readFile(path.join(engineersDir, "criteriaeng.md"), "utf8");
    assert.match(mdInline, /## Success Criteria\n\nLine 1\nLine 2/);

    // 2. create with --success-criteria-file (CRLF normalized)
    const createdFromFile = invokeCli(
      [
        "create",
        "--name",
        "CriteriaFileEng",
        "--success-criteria-file",
        scFile,
        "--provider",
        "codex",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(createdFromFile.code, 0, createdFromFile.stderr);
    assert.equal(
      JSON.parse(createdFromFile.stdout).successCriteria,
      "First criterion\nSecond criterion",
    );

    // 3. show --json and human output ordering
    const shownJson = invokeCli(["show", "criteriaeng", "--json"], { engineersDir });
    assert.equal(shownJson.code, 0, shownJson.stderr);
    assert.equal(JSON.parse(shownJson.stdout).successCriteria, "Line 1\nLine 2");

    const shownHuman = invokeCli(["show", "criteriaeng"], { engineersDir });
    assert.equal(shownHuman.code, 0, shownHuman.stderr);
    assert.match(shownHuman.stdout, /Success Criteria:\nLine 1\nLine 2/);
    const jobIdx = shownHuman.stdout.indexOf("Job Description:");
    const scIdx = shownHuman.stdout.indexOf("Success Criteria:");
    const callIdx = shownHuman.stdout.indexOf("When to Call:");
    assert.ok(jobIdx !== -1 && jobIdx < scIdx && scIdx < callIdx);

    // 4. edit omitting --success-criteria preserves existing value
    const editPreserved = invokeCli(
      ["edit", "criteriaeng", "--goal", "New goal.", "--json"],
      { engineersDir },
    );
    assert.equal(editPreserved.code, 0, editPreserved.stderr);
    assert.equal(JSON.parse(editPreserved.stdout).successCriteria, "Line 1\nLine 2");

    // 5. edit with --success-criteria-file updates value
    const editFile = invokeCli(
      ["edit", "criteriaeng", "--success-criteria-file", scUpdatedFile, "--json"],
      { engineersDir },
    );
    assert.equal(editFile.code, 0, editFile.stderr);
    assert.equal(
      JSON.parse(editFile.stdout).successCriteria,
      "Updated criterion 1\nUpdated criterion 2",
    );

    // 6. duplicate preserves, overrides (inline & file), and clears without mutating source
    const dupPreserved = invokeCli(
      ["duplicate", "criteriaeng", "--slug", "dup-keep", "--json"],
      { engineersDir },
    );
    assert.equal(dupPreserved.code, 0, dupPreserved.stderr);
    assert.equal(
      JSON.parse(dupPreserved.stdout).successCriteria,
      "Updated criterion 1\nUpdated criterion 2",
    );

    const dupInline = invokeCli(
      [
        "duplicate",
        "criteriaeng",
        "--slug",
        "dup-inline",
        "--success-criteria",
        "Custom copy criteria",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(dupInline.code, 0, dupInline.stderr);
    assert.equal(JSON.parse(dupInline.stdout).successCriteria, "Custom copy criteria");

    const dupFile = invokeCli(
      [
        "duplicate",
        "criteriaeng",
        "--slug",
        "dup-file",
        "--success-criteria-file",
        scDupFile,
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(dupFile.code, 0, dupFile.stderr);
    assert.equal(JSON.parse(dupFile.stdout).successCriteria, "Dup file criterion");

    const dupCleared = invokeCli(
      ["duplicate", "criteriaeng", "--slug", "dup-clear", "--success-criteria", "", "--json"],
      { engineersDir },
    );
    assert.equal(dupCleared.code, 0, dupCleared.stderr);
    assert.equal(JSON.parse(dupCleared.stdout).successCriteria, "");
    const mdDupCleared = await readFile(path.join(engineersDir, "dup-clear.md"), "utf8");
    assert.equal(mdDupCleared.includes("## Success Criteria"), false);

    // Source remains untouched
    assert.equal(
      JSON.parse(invokeCli(["show", "criteriaeng", "--json"], { engineersDir }).stdout).successCriteria,
      "Updated criterion 1\nUpdated criterion 2",
    );

    // 7. edit --success-criteria "" clears and omits section from disk
    const cleared = invokeCli(
      ["edit", "criteriaeng", "--success-criteria", "", "--json"],
      { engineersDir },
    );
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.equal(JSON.parse(cleared.stdout).successCriteria, "");
    const mdCleared = await readFile(path.join(engineersDir, "criteriaeng.md"), "utf8");
    assert.equal(mdCleared.includes("## Success Criteria"), false);
    const showEmptyHuman = invokeCli(["show", "criteriaeng"], { engineersDir });
    assert.equal(showEmptyHuman.code, 0, showEmptyHuman.stderr);
    assert.match(showEmptyHuman.stdout, /Success Criteria:\n\(empty\)/);

    // 8. Error cases
    const conflict = invokeCli(
      ["edit", "criteriaeng", "--success-criteria", "A", "--success-criteria-file", scFile],
      { engineersDir },
    );
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /Cannot pass both --success-criteria and --success-criteria-file/);

    const missingFile = invokeCli(
      ["edit", "criteriaeng", "--success-criteria-file", path.join(root, "nope.txt")],
      { engineersDir },
    );
    assert.equal(missingFile.code, 1);
    assert.match(missingFile.stderr, /File not found for --success-criteria-file/);
  } finally {
    await env.cleanup();
  }
});

test("subprocess smoke: stdin '-' works for --success-criteria-file across create, edit, and duplicate, and rejects double stdin", async () => {
  const env = await createTempEnv("paseo-engineers-cli-sc-stdin-");
  const subEnv = { PASEO_ENGINEERS_DIR: env.engineersDir };

  try {
    const createRes = await runSubprocessWithStdin(
      ["create", "--name", "StdinCriteria", "--success-criteria-file", "-", "--provider", "codex", "--json"],
      { input: "Piped criterion 1\r\nPiped criterion 2\r\n", env: subEnv },
    );
    assert.equal(createRes.code, 0, createRes.stderr);
    assert.equal(
      JSON.parse(createRes.stdout).successCriteria,
      "Piped criterion 1\nPiped criterion 2",
    );
    const createdMd = await readFile(path.join(env.engineersDir, "stdincriteria.md"), "utf8");
    assert.match(createdMd, /## Success Criteria\n\nPiped criterion 1\nPiped criterion 2/);

    const editRes = await runSubprocessWithStdin(
      ["edit", "stdincriteria", "--success-criteria-file", "-", "--json"],
      { input: "Edited piped criterion\r\n", env: subEnv },
    );
    assert.equal(editRes.code, 0, editRes.stderr);
    assert.equal(JSON.parse(editRes.stdout).successCriteria, "Edited piped criterion");

    const dupRes = await runSubprocessWithStdin(
      ["duplicate", "stdincriteria", "--slug", "stdincriteria-dup", "--success-criteria-file", "-", "--json"],
      { input: "Duplicated piped criterion\r\n", env: subEnv },
    );
    assert.equal(dupRes.code, 0, dupRes.stderr);
    assert.equal(JSON.parse(dupRes.stdout).successCriteria, "Duplicated piped criterion");

    const doubleStdin = await runSubprocessWithStdin(
      ["create", "--name", "DoubleScStdin", "--goal-file", "-", "--success-criteria-file", "-"],
      { input: "data\n", env: subEnv },
    );
    assert.equal(doubleStdin.code, 1);
    assert.match(doubleStdin.stderr, /Standard input \(-\) can only be used for one file flag/);
  } finally {
    await env.cleanup();
  }
});

test("CLI global memory/skills flags across create, show, edit, duplicate, and _shared slug rejection", async () => {
  const env = await createTempEnv("paseo-engineers-cli-global-flags-");
  const { engineersDir } = env;

  try {
    // 1. Create without flags omits both fields in JSON, disk Markdown, and human show output
    const baseRes = invokeCli(
      ["create", "--name", "BaseEng", "--provider", "codex", "--json"],
      { engineersDir },
    );
    assert.equal(baseRes.code, 0, baseRes.stderr);
    const baseJson = JSON.parse(baseRes.stdout);
    assert.equal("globalMemoryEnabled" in baseJson, false);
    assert.equal("globalSkillsEnabled" in baseJson, false);
    const baseMd = await readFile(path.join(engineersDir, "baseeng.md"), "utf8");
    assert.doesNotMatch(baseMd, /globalMemoryEnabled|globalSkillsEnabled/);
    const baseShowHuman = invokeCli(["show", "baseeng"], { engineersDir });
    assert.equal(baseShowHuman.code, 0);
    assert.doesNotMatch(baseShowHuman.stdout, /^Global:/m);

    // 2. Create with explicit true and false flags
    const flaggedRes = invokeCli(
      [
        "create",
        "--name",
        "FlagEng",
        "--provider",
        "codex",
        "--global-memory",
        "--no-global-skills",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(flaggedRes.code, 0, flaggedRes.stderr);
    const flagged = JSON.parse(flaggedRes.stdout);
    assert.equal(flagged.globalMemoryEnabled, true);
    assert.equal(flagged.globalSkillsEnabled, false);
    const flaggedMd = await readFile(path.join(engineersDir, "flageng.md"), "utf8");
    assert.match(flaggedMd, /^globalMemoryEnabled: true$/m);
    assert.match(flaggedMd, /^globalSkillsEnabled: false$/m);
    const flaggedShowHuman = invokeCli(["show", "flageng"], { engineersDir });
    assert.equal(flaggedShowHuman.code, 0);
    assert.match(flaggedShowHuman.stdout, /Global:\s+memory=on, skills=off/);

    // 3. Edit without flags preserves both; edit with opposite flags flips both
    const preserved = JSON.parse(
      invokeCli(["edit", "flageng", "--goal", "Updated goal", "--json"], { engineersDir }).stdout,
    );
    assert.equal(preserved.globalMemoryEnabled, true);
    assert.equal(preserved.globalSkillsEnabled, false);

    const flipped = JSON.parse(
      invokeCli(
        ["edit", "flageng", "--no-global-memory", "--global-skills", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(flipped.globalMemoryEnabled, false);
    assert.equal(flipped.globalSkillsEnabled, true);

    // 4. Duplicate inherits by default and overrides without mutating source
    const dupInherit = JSON.parse(
      invokeCli(["duplicate", "flageng", "--slug", "flag-copy", "--json"], { engineersDir }).stdout,
    );
    assert.equal(dupInherit.globalMemoryEnabled, false);
    assert.equal(dupInherit.globalSkillsEnabled, true);

    const dupOverride = JSON.parse(
      invokeCli(
        [
          "duplicate",
          "flageng",
          "--slug",
          "flag-override",
          "--global-memory",
          "--no-global-skills",
          "--json",
        ],
        { engineersDir },
      ).stdout,
    );
    assert.equal(dupOverride.globalMemoryEnabled, true);
    assert.equal(dupOverride.globalSkillsEnabled, false);
    const sourceCheck = JSON.parse(
      invokeCli(["show", "flageng", "--json"], { engineersDir }).stdout,
    );
    assert.equal(sourceCheck.globalMemoryEnabled, false);
    assert.equal(sourceCheck.globalSkillsEnabled, true);

    // 5. Conflicting flags and reserved _shared slug fail cleanly
    for (const argv of [
      ["create", "--name", "Conflict1", "--global-memory", "--no-global-memory"],
      ["create", "--name", "Conflict2", "--global-skills", "--no-global-skills"],
      ["edit", "flageng", "--global-memory", "--no-global-memory"],
      ["edit", "flageng", "--global-skills", "--no-global-skills"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /Cannot pass both/);
    }

    const sharedSlug = invokeCli(["create", "--name", "Shared", "--slug", "_shared"], { engineersDir });
    assert.equal(sharedSlug.code, 1);
    assert.match(sharedSlug.stderr, /Invalid slug/);
  } finally {
    await env.cleanup();
  }
});

test("CLI project assign/list/set-instructions/set-default preserve project memory/mute/skills flags", async () => {
  const env = await createTempEnv("paseo-engineers-cli-proj-flags-");
  const { engineersDir, projectDir } = env;

  try {
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });
    invokeCli(["create", "--name", "Beta", "--provider", "codex"], { engineersDir });
    const teamFilePath = path.join(projectDir, ".paseo", "engineers.json");

    // 1. Assign without flags omits all 3 fields
    const betaAssign = JSON.parse(
      invokeCli(["project", "assign", "beta", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal("projectMemoryEnabled" in betaAssign, false);
    assert.equal("muteGlobalMemory" in betaAssign, false);
    assert.equal("projectSkillsEnabled" in betaAssign, false);

    // 2. Assign with explicit true and explicit false flags
    const alphaAssign = JSON.parse(
      invokeCli(
        [
          "project",
          "assign",
          "alpha",
          "--project",
          projectDir,
          "--instructions",
          "Keep lean",
          "--default",
          "--project-memory",
          "--no-mute-global-memory",
          "--project-skills",
          "--json",
        ],
        { engineersDir },
      ).stdout,
    );
    assert.equal(alphaAssign.projectMemoryEnabled, true);
    assert.equal(alphaAssign.muteGlobalMemory, false);
    assert.equal(alphaAssign.projectSkillsEnabled, true);
    assert.equal(alphaAssign.default, true);

    const listed = JSON.parse(
      invokeCli(["project", "list", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    const alphaListed = listed.engineers.find((e) => e.slug === "alpha");
    assert.equal(alphaListed.projectMemoryEnabled, true);
    assert.equal(alphaListed.muteGlobalMemory, false);
    assert.equal(alphaListed.projectSkillsEnabled, true);

    // 3. Re-assign with only --instructions preserves all 3 flags
    const alphaReassign = JSON.parse(
      invokeCli(
        ["project", "assign", "alpha", "--project", projectDir, "--instructions", "Updated", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(alphaReassign.projectMemoryEnabled, true);
    assert.equal(alphaReassign.muteGlobalMemory, false);
    assert.equal(alphaReassign.projectSkillsEnabled, true);

    // 4. set-instructions preserves all 3 flags AND default
    const instRes = invokeCli(
      ["project", "set-instructions", "alpha", "--project", projectDir, "--instructions", "Via set-instructions", "--json"],
      { engineersDir },
    );
    assert.equal(instRes.code, 0, instRes.stderr);
    const diskAfterInst = JSON.parse(await readFile(teamFilePath, "utf8"));
    assert.deepEqual(diskAfterInst.engineers.alpha, {
      instructions: "Via set-instructions",
      default: true,
      projectMemoryEnabled: true,
      muteGlobalMemory: false,
      projectSkillsEnabled: true,
    });

    // 5. set-default <other> and set-default --none preserve all 3 flags
    assert.equal(
      invokeCli(["project", "set-default", "beta", "--project", projectDir, "--json"], { engineersDir }).code,
      0,
    );
    const diskAfterOther = JSON.parse(await readFile(teamFilePath, "utf8"));
    assert.equal(diskAfterOther.engineers.beta.default, true);
    assert.equal(diskAfterOther.engineers.alpha.default, undefined);
    assert.equal(diskAfterOther.engineers.alpha.projectMemoryEnabled, true);
    assert.equal(diskAfterOther.engineers.alpha.muteGlobalMemory, false);
    assert.equal(diskAfterOther.engineers.alpha.projectSkillsEnabled, true);

    assert.equal(
      invokeCli(["project", "set-default", "--none", "--project", projectDir, "--json"], { engineersDir }).code,
      0,
    );
    const diskAfterNone = JSON.parse(await readFile(teamFilePath, "utf8"));
    assert.equal(diskAfterNone.engineers.beta.default, undefined);
    assert.equal(diskAfterNone.engineers.alpha.projectMemoryEnabled, true);
    assert.equal(diskAfterNone.engineers.alpha.muteGlobalMemory, false);
    assert.equal(diskAfterNone.engineers.alpha.projectSkillsEnabled, true);

    // 6. Conflicting project flags exit 1
    for (const argv of [
      ["project", "assign", "alpha", "--project", projectDir, "--project-memory", "--no-project-memory"],
      ["project", "assign", "alpha", "--project", projectDir, "--mute-global-memory", "--no-mute-global-memory"],
      ["project", "assign", "alpha", "--project", projectDir, "--project-skills", "--no-project-skills"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /Cannot pass both/);
    }
  } finally {
    await env.cleanup();
  }
});
