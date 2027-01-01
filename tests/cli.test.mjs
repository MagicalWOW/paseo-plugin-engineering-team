import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import {
  RESERVED_SLASH_COMMANDS as CLI_RESERVED_SLASH_COMMANDS,
  detectGitWorktree,
  parseEngineerMarkdown,
  resolveProjectRoot,
  serializeEngineerMarkdown,
} from "../scripts/paseo-engineers.mjs";
import {
  EngineerConfigSchema,
  ProjectTeamConfigSchema,
  RESERVED_SLASH_COMMANDS as SHARED_RESERVED_SLASH_COMMANDS,
} from "../shared/types.ts";
import { invokeCli, withIsolatedTempDir } from "./helpers/mock-paseo.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(
  import.meta.dirname,
  "../scripts/paseo-engineers.mjs",
);

function captureSyncConsoleErrors(fn) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  try {
    return { result: fn(), errors };
  } finally {
    console.error = original;
  }
}

function runSubprocessWithStdin(args, { input, env, cwd } = {}) {
  const subEnv = { ...process.env, ...env };
  delete subEnv.PASEO_ENGINEERS_DATA_DIR;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: subEnv,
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

describe("paseo-engineers CLI", { concurrency: true }, () => {
test("paseo-engineers CLI full CRUD, duplicate, guilds, and project lifecycle (in-process)", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-crud-", async ({ engineersDir, projectDir }) => {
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

    // 5. Project assign, --default, set-default, unassign
    const a1 = JSON.parse(
      invokeCli(
        ["project", "assign", "frontenddev", "--project", projectDir, "--default", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(a1.default, true);
    assert.equal("instructions" in a1, false);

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
  });
});

test("CLI reports exit code 1 on invalid flags, missing targets, and conflicting options", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-errors-", async ({ engineersDir, projectDir }) => {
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
      [["project", "assign", "alpha", "--project", projectDir, "--instructions", "Hi"], /Unknown option/],
      [["project", "unassign", "alpha", "--project", projectDir], /not assigned/],
      [["project", "set-instructions", "alpha", "--project", projectDir], /Unknown project subcommand/],
      [["project", "set-default", "alpha", "--project", projectDir], /not assigned/],
      [["project", "set-default", "--none", "alpha", "--project", projectDir], /Usage: paseo-engineers project set-default --none/],
    ];

    for (const [argv, pattern] of errorCases) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /^Error:/);
      assert.match(res.stderr, pattern);
    }
  });
});

test("edit --new-slug renames atomically and rejects collisions without clobbering files", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-rename-", async ({ engineersDir }) => {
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
  });
});

test("profile/custom mode switching, validation, and --unset-option across create, edit, and duplicate", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-dup-mode-", async ({ engineersDir }) => {
    // Profile engineer cannot combine --profile with custom model options
    const badCreate = invokeCli(
      ["create", "--name", "BadProfile", "--profile", "prof_1", "--set-option", "fast_mode=true"],
      { engineersDir },
    );
    assert.equal(badCreate.code, 1);
    assert.match(badCreate.stderr, /Cannot combine --profile with custom model options/);

    const createdProfile = invokeCli(
      ["create", "--name", "ProfileEng", "--profile", "prof_1", "--json"],
      { engineersDir },
    );
    assert.equal(createdProfile.code, 0, createdProfile.stderr);
    assert.equal(createdProfile.stderr, "");
    const src = JSON.parse(createdProfile.stdout);
    assert.equal(src.modelConfigMode, "profile");
    assert.equal(src.agentProfileId, "prof_1");

    // Passing custom model fields to a profile-mode engineer without switching mode fails on edit & duplicate
    for (const argv of [
      ["edit", "profileeng", "--model", "gpt-5"],
      ["edit", "profileeng", "--mode", "full-access"],
      ["edit", "profileeng", "--thinking", "high"],
      ["edit", "profileeng", "--provider-options", '{"fast_mode":true}'],
      ["edit", "profileeng", "--set-option", "fast_mode=true"],
      ["edit", "profileeng", "--unset-option", "fast_mode"],
      ["duplicate", "profileeng", "--slug", "dup-custom-only", "--model", "gpt-5"],
      ["duplicate", "profileeng", "--slug", "dup-opt-only", "--set-option", "fast_mode=true"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /uses profile mode.*ignored in profile mode/i);
    }

    // Combining --profile with --provider or --clear-profile fails across create, edit, duplicate
    for (const argv of [
      ["create", "--name", "Mix1", "--profile", "prof_1", "--provider", "codex"],
      ["edit", "profileeng", "--profile", "prof_2", "--provider", "codex"],
      ["edit", "profileeng", "--profile", "prof_2", "--clear-profile"],
      ["duplicate", "profileeng", "--slug", "dup-both", "--profile", "prof_2", "--provider", "codex"],
      ["duplicate", "profileeng", "--slug", "dup-clear-mix", "--profile", "prof_2", "--clear-profile"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /Cannot (?:combine --profile|pass both --profile and --clear-profile)/);
    }

    // Empty --profile or --provider fails consistently across create, edit, duplicate
    for (const argv of [
      ["create", "--name", "EmptyProf", "--profile", ""],
      ["create", "--name", "EmptyProv", "--provider", "   "],
      ["edit", "profileeng", "--profile", ""],
      ["edit", "profileeng", "--provider", ""],
      ["duplicate", "profileeng", "--slug", "dup-empty-prof", "--profile", "  "],
      ["duplicate", "profileeng", "--slug", "dup-empty-prov", "--provider", ""],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /Option --(?:profile|provider) cannot be empty/);
    }

    // --provider alone switches to custom and clears stale agentProfileId
    const customOnly = invokeCli(
      [
        "duplicate",
        "profileeng",
        "--slug",
        "dup-provider",
        "--provider",
        "codex",
        "--set-option",
        "fast_mode=true",
        "--set-option",
        "retries=2",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(customOnly.code, 0, customOnly.stderr);
    const customOnlyJson = JSON.parse(customOnly.stdout);
    assert.equal(customOnlyJson.modelConfigMode, "custom");
    assert.equal(customOnlyJson.agentProfileId, "");
    assert.equal(customOnlyJson.provider, "codex");
    assert.deepEqual(customOnlyJson.providerOptions, { fast_mode: true, retries: 2 });

    // --profile alone on duplicate switches to profile and clears custom fields from a custom source
    const profileFromCustom = JSON.parse(
      invokeCli(["duplicate", "dup-provider", "--slug", "dup-profile", "--profile", "prof_2", "--json"], {
        engineersDir,
      }).stdout,
    );
    assert.equal(profileFromCustom.modelConfigMode, "profile");
    assert.equal(profileFromCustom.agentProfileId, "prof_2");
    assert.equal(profileFromCustom.provider, "");
    assert.equal(profileFromCustom.model, "");
    assert.deepEqual(profileFromCustom.providerOptions, {});

    // --clear-profile alone switches to custom with cleared agentProfileId and warns about missing provider
    const cleared = invokeCli(
      ["duplicate", "profileeng", "--slug", "dup-clear", "--clear-profile", "--json"],
      { engineersDir },
    );
    assert.equal(cleared.code, 0);
    assert.match(cleared.stderr, /Warning:.*no profile or provider configured/);
    const clearedJson = JSON.parse(cleared.stdout);
    assert.equal(clearedJson.modelConfigMode, "custom");
    assert.equal(clearedJson.agentProfileId, "");
    assert.equal(clearedJson.provider, "");

    // edit --unset-option & invalid --provider-options / --set-option on custom engineer
    const edited = JSON.parse(
      invokeCli(
        ["edit", "dup-provider", "--unset-option", "retries", "--set-option", "tag=@qa", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.deepEqual(edited.providerOptions, { fast_mode: true, tag: "@qa" });

    assert.equal(invokeCli(["edit", "dup-provider", "--provider-options", "{bad"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--provider-options", "[1]"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--provider-options", '{"nested":{"a":1}}'], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--set-option", "noequals"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--set-option", "=val"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--set-option", "__proto__=1"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--set-option", "constructor=1"], { engineersDir }).code, 1);
    assert.equal(invokeCli(["edit", "dup-provider", "--unset-option", ""], { engineersDir }).code, 1);
    assert.equal(
      invokeCli(["edit", "dup-provider", "--set-option", "k=1", "--unset-option", "k"], { engineersDir }).code,
      1,
    );

    // Original file remains uncorrupted
    const stillGood = JSON.parse(invokeCli(["show", "dup-provider", "--json"], { engineersDir }).stdout);
    assert.deepEqual(stillGood.providerOptions, { fast_mode: true, tag: "@qa" });
  });
});

test("--set-option preserves literal # characters without YAML comment stripping", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-hash-opt-", async ({ engineersDir }) => {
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
  });
});

test("--*-file flags normalize CRLF, reject conflicts and missing files, and --allow-missing works", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-files-", async ({ root, engineersDir, projectDir }) => {
    const goalFile = path.join(root, "goal.txt");
    const descFile = path.join(root, "desc.txt");
    const callFile = path.join(root, "call.txt");
    const avoidFile = path.join(root, "avoid.txt");

    await writeFile(goalFile, "Goal line 1\r\nGoal line 2\r\n", "utf8");
    await writeFile(descFile, "Desc line\r\n", "utf8");
    await writeFile(callFile, "Call line\r\n", "utf8");
    await writeFile(avoidFile, "Avoid line\r\n", "utf8");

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
        "--allow-missing",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(assignedGhost.code, 0);
    assert.equal(JSON.parse(assignedGhost.stdout).exists, false);

    const listed = JSON.parse(
      invokeCli(["project", "list", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal(listed.engineers[0].slug, "ghost");
    assert.equal(listed.engineers[0].exists, false);
  });
});

test("resolveProjectRoot discovers .git dir and .git worktree file, and malformed JSON blocks all project commands", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-git-", async ({ root, engineersDir }) => {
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
      ["project", "set-default", "alpha", "--project", repoDir],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, /Failed to parse/);
    }
    assert.equal(await readFile(badFile, "utf8"), badContent);
  });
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

test("subprocess smoke: stdin '-' works for create and edit", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-sub-ok-", async ({ engineersDir }) => {
    const subEnv = { PASEO_ENGINEERS_DIR: engineersDir };
    const createRes = await runSubprocessWithStdin(
      ["create", "--name", "StdinDev", "--goal-file", "-", "--provider", "codex", "--json"],
      { input: "Piped goal line 1\nPiped goal line 2\n", env: subEnv },
    );
    assert.equal(createRes.code, 0, createRes.stderr);
    assert.equal(JSON.parse(createRes.stdout).goal, "Piped goal line 1\nPiped goal line 2");

    const editRes = await runSubprocessWithStdin(
      ["edit", "stdindev", "--job-description-file", "-", "--json"],
      { input: "Piped job description\r\n", env: subEnv },
    );
    assert.equal(editRes.code, 0, editRes.stderr);
    assert.equal(JSON.parse(editRes.stdout).jobDescription, "Piped job description");
  });
});

test("subprocess smoke: double stdin '-' fails cleanly with exit code 1", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-sub-err-", async ({ engineersDir }) => {
    const res = await runSubprocessWithStdin(
      ["create", "--name", "DoubleStdin", "--goal-file", "-", "--job-description-file", "-"],
      { input: "data\n", env: { PASEO_ENGINEERS_DIR: engineersDir } },
    );
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Standard input \(-\) can only be used for one file flag/);
  });
});

test("CLI --success-criteria and --success-criteria-file lifecycle across create, show, edit, and duplicate", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-sc-", async ({ root, engineersDir }) => {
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
  });
});

test("subprocess smoke: stdin '-' works for --success-criteria-file across create, edit, and duplicate, and rejects double stdin", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-sc-stdin-", async ({ engineersDir }) => {
    const subEnv = { PASEO_ENGINEERS_DIR: engineersDir };
    const [createRes, doubleStdin] = await Promise.all([
      runSubprocessWithStdin(
        ["create", "--name", "StdinCriteria", "--success-criteria-file", "-", "--provider", "codex", "--json"],
        { input: "Piped criterion 1\r\nPiped criterion 2\r\n", env: subEnv },
      ),
      runSubprocessWithStdin(
        ["create", "--name", "DoubleScStdin", "--goal-file", "-", "--success-criteria-file", "-"],
        { input: "data\n", env: subEnv },
      ),
    ]);
    assert.equal(createRes.code, 0, createRes.stderr);
    assert.equal(
      JSON.parse(createRes.stdout).successCriteria,
      "Piped criterion 1\nPiped criterion 2",
    );
    const createdMd = await readFile(path.join(engineersDir, "stdincriteria.md"), "utf8");
    assert.match(createdMd, /## Success Criteria\n\nPiped criterion 1\nPiped criterion 2/);

    assert.equal(doubleStdin.code, 1);
    assert.match(doubleStdin.stderr, /Standard input \(-\) can only be used for one file flag/);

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
  });
});

test("CLI global memory/skills flags across create, show, edit, duplicate, and _shared slug rejection", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-global-flags-", async ({ engineersDir }) => {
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
  });
});

test("CLI project assign/list/set-default preserve project memory/mute/skills flags and drop legacy instructions", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-proj-flags-", async ({ engineersDir, projectDir }) => {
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
    assert.equal("instructions" in betaAssign, false);

    // 2. Assign with explicit true and explicit false flags
    const alphaAssign = JSON.parse(
      invokeCli(
        [
          "project",
          "assign",
          "alpha",
          "--project",
          projectDir,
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
    assert.equal("instructions" in alphaListed, false);

    // 3. Re-assign without flags preserves all 3 flags and default
    const alphaReassign = JSON.parse(
      invokeCli(
        ["project", "assign", "alpha", "--project", projectDir, "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(alphaReassign.projectMemoryEnabled, true);
    assert.equal(alphaReassign.muteGlobalMemory, false);
    assert.equal(alphaReassign.projectSkillsEnabled, true);
    assert.equal(alphaReassign.default, true);

    // 4. Legacy instructions saved in .paseo/engineers.json are silently ignored on read and dropped on next save
    await writeFile(
      teamFilePath,
      JSON.stringify(
        {
          version: 1,
          engineers: {
            alpha: {
              instructions: "Legacy rule to ignore and drop",
              default: true,
              projectMemoryEnabled: true,
              muteGlobalMemory: false,
              projectSkillsEnabled: true,
            },
            beta: { instructions: "Old beta rule" },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    const legacyListRes = invokeCli(["project", "list", "--project", projectDir, "--json"], { engineersDir });
    assert.equal(legacyListRes.code, 0, legacyListRes.stderr);
    assert.equal(legacyListRes.stderr, "");
    const legacyList = JSON.parse(legacyListRes.stdout);
    assert.equal("instructions" in legacyList.engineers[0], false);
    assert.equal("instructions" in legacyList.engineers[1], false);

    // 4b. project assign drops legacy instructions from disk while preserving flags
    assert.equal(
      invokeCli(["project", "assign", "beta", "--project", projectDir, "--project-skills", "--json"], { engineersDir }).code,
      0,
    );
    const diskAfterAssign = JSON.parse(await readFile(teamFilePath, "utf8"));
    assert.equal("instructions" in diskAfterAssign.engineers.alpha, false);
    assert.equal("instructions" in diskAfterAssign.engineers.beta, false);
    assert.equal(diskAfterAssign.engineers.beta.projectSkillsEnabled, true);

    // Restore legacy instructions to verify set-default also drops them
    await writeFile(
      teamFilePath,
      JSON.stringify(
        {
          version: 1,
          engineers: {
            alpha: {
              instructions: "Legacy rule to ignore and drop",
              default: true,
              projectMemoryEnabled: true,
              muteGlobalMemory: false,
              projectSkillsEnabled: true,
            },
            beta: { instructions: "Old beta rule" },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    // 5. set-default <other> and set-default --none preserve all 3 flags and drop legacy instructions
    assert.equal(
      invokeCli(["project", "set-default", "beta", "--project", projectDir, "--json"], { engineersDir }).code,
      0,
    );
    const diskAfterOther = JSON.parse(await readFile(teamFilePath, "utf8"));
    assert.equal(diskAfterOther.engineers.beta.default, true);
    assert.equal("instructions" in diskAfterOther.engineers.beta, false);
    assert.equal("instructions" in diskAfterOther.engineers.alpha, false);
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
  });
});

test("CLI reserved slash commands share canonical source and warn on non-shortcut slugs, unconfigured creates, and provider swaps", async () => {
  assert.equal(CLI_RESERVED_SLASH_COMMANDS, SHARED_RESERVED_SLASH_COMMANDS);

  await withIsolatedTempDir("paseo-engineers-cli-warnings-", async ({ engineersDir }) => {
    // Creating without --profile or --provider succeeds with a clear stderr warning and shows (unset)
    const unconfigured = invokeCli(["create", "--name", "DraftEng", "--json"], { engineersDir });
    assert.equal(unconfigured.code, 0);
    assert.match(unconfigured.stderr, /Warning:/);
    assert.match(unconfigured.stderr, /profile|provider/i);
    assert.equal(JSON.parse(unconfigured.stdout).slug, "drafteng");

    const showUnconfigured = invokeCli(["show", "drafteng"], { engineersDir });
    assert.equal(showUnconfigured.code, 0);
    assert.match(showUnconfigured.stdout, /Config:\s+\(unset\)/);

    const listUnconfigured = invokeCli(["list"], { engineersDir });
    assert.equal(listUnconfigured.code, 0);
    assert.match(listUnconfigured.stdout, /\(unset\)/);
    assert.doesNotMatch(listUnconfigured.stdout, /\(default\)/);

    // Reserved slash command slugs (both built-in and plugin-owned) warn on create while keeping JSON stdout valid
    for (const [name, expectedSlug] of [
      ["Plan", "plan"],
      ["Dream", "dream"],
    ]) {
      const reservedCreate = invokeCli(
        ["create", "--name", name, "--provider", "codex", "--json"],
        { engineersDir },
      );
      assert.equal(reservedCreate.code, 0);
      assert.equal(JSON.parse(reservedCreate.stdout).slug, expectedSlug);
      assert.match(reservedCreate.stderr, /Warning:/);
      assert.match(reservedCreate.stderr, /reserved/i);
    }

    // Digit-prefixed slug warns on create
    const digitCreate = invokeCli(
      ["create", "--name", "2nd Reviewer", "--provider", "codex", "--json"],
      { engineersDir },
    );
    assert.equal(digitCreate.code, 0);
    assert.equal(JSON.parse(digitCreate.stdout).slug, "2nd-reviewer");
    assert.match(digitCreate.stderr, /Warning:/);
    assert.match(digitCreate.stderr, /digit/i);

    // Normal slug with provider emits no warnings
    const normal = invokeCli(
      ["create", "--name", "Backend Dev", "--provider", "codex", "--model", "gpt-5.4", "--json"],
      { engineersDir },
    );
    assert.equal(normal.code, 0);
    assert.equal(normal.stderr, "");

    // Duplicate to reserved/digit slug warns
    const dupReserved = invokeCli(
      ["duplicate", "backend-dev", "--slug", "review", "--json"],
      { engineersDir },
    );
    assert.equal(dupReserved.code, 0);
    assert.match(dupReserved.stderr, /Warning:/);
    assert.match(dupReserved.stderr, /reserved/i);

    // Rename to digit slug warns about non-shortcut AND project team files
    const renameDigit = invokeCli(
      ["edit", "review", "--new-slug", "3d-ops", "--json"],
      { engineersDir },
    );
    assert.equal(renameDigit.code, 0);
    assert.match(renameDigit.stderr, /Warning:.*digit/i);
    assert.match(renameDigit.stderr, /Warning:.*\.paseo\/engineers\.json/);

    // Changing provider while keeping old model warns on both edit and duplicate unless --model is passed
    const swapWarn = invokeCli(
      ["edit", "backend-dev", "--provider", "claude", "--json"],
      { engineersDir },
    );
    assert.equal(swapWarn.code, 0);
    assert.equal(JSON.parse(swapWarn.stdout).provider, "claude");
    assert.equal(JSON.parse(swapWarn.stdout).model, "gpt-5.4");
    assert.match(swapWarn.stderr, /Warning:/);
    assert.ok(swapWarn.stderr.includes("codex") && swapWarn.stderr.includes("claude") && swapWarn.stderr.includes("gpt-5.4"));

    const dupSwapWarn = invokeCli(
      ["duplicate", "backend-dev", "--slug", "backend-swap", "--provider", "codex", "--json"],
      { engineersDir },
    );
    assert.equal(dupSwapWarn.code, 0);
    assert.equal(JSON.parse(dupSwapWarn.stdout).provider, "codex");
    assert.equal(JSON.parse(dupSwapWarn.stdout).model, "gpt-5.4");
    assert.match(dupSwapWarn.stderr, /Warning:/);
    assert.ok(dupSwapWarn.stderr.includes("claude") && dupSwapWarn.stderr.includes("codex") && dupSwapWarn.stderr.includes("gpt-5.4"));

    const swapClean = invokeCli(
      ["edit", "backend-dev", "--provider", "codex", "--model", "", "--json"],
      { engineersDir },
    );
    assert.equal(swapClean.code, 0);
    assert.equal(swapClean.stderr, "");
    assert.equal(JSON.parse(swapClean.stdout).model, "");
  });
});

test("CLI rejects empty identifiers, no-op edit, bad guild/option combos, and handles duplicate partial inputs cleanly", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-strict-", async ({ engineersDir }) => {
    invokeCli(["create", "--name", "Alpha", "--provider", "codex", "--guilds", "Core"], { engineersDir });

    const errorCases = [
      [["create", "--name", ""], /Option --name cannot be empty/],
      [["create", "--name", "   "], /Option --name cannot be empty/],
      [["create", "--name", "!!!"], /Could not derive a valid slug/],
      [["create", "--name", "Foo", "--slug", ""], /Invalid slug/],
      [["edit", "alpha"], /No changes specified/],
      [["edit", "alpha", "--json"], /No changes specified/],
      [["edit", "alpha", "--new-slug", ""], /Invalid new-slug/],
      [["edit", "alpha", "--new-slug", "   "], /Invalid new-slug/],
      [["edit", "alpha", "--name", ""], /Option --name cannot be empty/],
      [["edit", "alpha", "--add-guild", ""], /Option --add-guild cannot be empty/],
      [["edit", "alpha", "--remove-guild", "  "], /Option --remove-guild cannot be empty/],
      [["edit", "alpha", "--add-guild", "QA", "--remove-guild", "qa"], /Cannot pass both --add-guild and --remove-guild/],
      [["duplicate", "alpha", "--name", ""], /Option --name cannot be empty/],
      [["duplicate", "alpha", "--name", "   "], /Option --name cannot be empty/],
      [["duplicate", "alpha", "--slug", "beta", "--name", ""], /Option --name cannot be empty/],
      [["duplicate", "alpha", "--slug", ""], /Invalid slug/],
      [["duplicate", "alpha", "--name", "!!!"], /Could not derive a valid slug/],
      [["duplicate", "alpha", "--name", "Alpha"], /already exists/],
      [["list", "--guild", ""], /Invalid --guild filter/],
      [["list", "--guild", "   "], /Invalid --guild filter/],
      [["help", "root"], /Unknown command "root"/],
      [["project", "help", "bogus"], /Unknown project subcommand "bogus"/],
    ];

    for (const [argv, pattern] of errorCases) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.match(res.stderr, pattern, `Unexpected stderr for ${argv.join(" ")}: ${res.stderr}`);
    }

    // Duplicate partial inputs: --name only, --slug only, neither
    const nameOnly = invokeCli(["duplicate", "alpha", "--name", "Beta Team", "--json"], { engineersDir });
    assert.equal(nameOnly.code, 0, nameOnly.stderr);
    assert.equal(JSON.parse(nameOnly.stdout).slug, "beta-team");
    assert.equal(JSON.parse(nameOnly.stdout).name, "Beta Team");

    const slugOnly = invokeCli(["duplicate", "alpha", "--slug", "alpha-alt", "--json"], { engineersDir });
    assert.equal(slugOnly.code, 0, slugOnly.stderr);
    assert.equal(JSON.parse(slugOnly.stdout).slug, "alpha-alt");
    assert.equal(JSON.parse(slugOnly.stdout).name, "Alpha Copy");

    const neither = invokeCli(["duplicate", "alpha", "--json"], { engineersDir });
    assert.equal(neither.code, 0, neither.stderr);
    assert.equal(JSON.parse(neither.stdout).slug, "alpha-copy");
    assert.equal(JSON.parse(neither.stdout).name, "Alpha Copy");
  });
});

test("CLI warns on rename/delete/unassign when knowledge directories are left behind", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-orphan-warn-", async ({ engineersDir, projectDir }) => {
    const globalRoot = path.dirname(engineersDir);
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });
    invokeCli(["create", "--name", "Clean", "--provider", "codex"], { engineersDir });

    const memDir = path.join(globalRoot, "memory", "alpha");
    const skillsDir = path.join(globalRoot, "skills", "alpha");
    await mkdir(memDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });

    // Same-slug rename is a safe no-op: does not delete the file or emit rename/orphan warnings
    const sameSlug = invokeCli(["edit", "alpha", "--new-slug", "alpha", "--json"], { engineersDir });
    assert.equal(sameSlug.code, 0, sameSlug.stderr);
    assert.equal(sameSlug.stderr, "");
    assert.equal(existsSync(path.join(engineersDir, "alpha.md")), true);

    // Rename warns about project files AND existing global memory/skills directories (leaving dirs intact)
    const renamed = invokeCli(["edit", "alpha", "--new-slug", "alpha-v2", "--json"], { engineersDir });
    assert.equal(renamed.code, 0);
    assert.match(renamed.stderr, /Warning:.*\.paseo\/engineers\.json/);
    assert.ok(renamed.stderr.includes(memDir));
    assert.ok(renamed.stderr.includes(skillsDir));
    assert.equal(existsSync(memDir), true);
    assert.equal(existsSync(skillsDir), true);

    // Delete with existing global memory dir warns and leaves directory intact
    const v2MemDir = path.join(globalRoot, "memory", "alpha-v2");
    await mkdir(v2MemDir, { recursive: true });
    const delWarn = invokeCli(["delete", "alpha-v2", "--json"], { engineersDir });
    assert.equal(delWarn.code, 0);
    assert.match(delWarn.stderr, /Warning:/);
    assert.ok(delWarn.stderr.includes(v2MemDir));
    assert.equal(existsSync(v2MemDir), true);

    // Delete without any global knowledge dirs emits no warning
    const delClean = invokeCli(["delete", "clean", "--json"], { engineersDir });
    assert.equal(delClean.code, 0);
    assert.equal(delClean.stderr, "");

    // project unassign warns when per-project knowledge directory exists (and leaves it intact); silent when absent
    invokeCli(["create", "--name", "Gamma", "--provider", "codex"], { engineersDir });
    invokeCli(["create", "--name", "Delta", "--provider", "codex"], { engineersDir });
    invokeCli(["project", "assign", "gamma", "--project", projectDir], { engineersDir });
    invokeCli(["project", "assign", "delta", "--project", projectDir], { engineersDir });
    const projKnowDir = path.join(projectDir, ".paseo", "engineers", "gamma");
    await mkdir(projKnowDir, { recursive: true });

    const unassignRes = invokeCli(["project", "unassign", "gamma", "--project", projectDir, "--json"], {
      engineersDir,
    });
    assert.equal(unassignRes.code, 0);
    assert.match(unassignRes.stderr, /Warning:/);
    assert.ok(unassignRes.stderr.includes(projKnowDir));
    assert.equal(existsSync(projKnowDir), true);

    const cleanUnassign = invokeCli(["project", "unassign", "delta", "--project", projectDir, "--json"], {
      engineersDir,
    });
    assert.equal(cleanUnassign.code, 0);
    assert.equal(cleanUnassign.stderr, "");
  });
});

test("CLI warns when auto-resolving a git worktree, avoids creating empty file on set-default --none, normalizes inline/file text, and keeps warnings on ctx.stderr", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-project-hardening-", async ({ root, engineersDir }) => {
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });

    // Create a realistic git main repo + linked worktrees (absolute & relative gitdir, bare repo, broken) + submodule layout
    const mainRepo = path.join(root, "main-repo");
    const wtGitDir = path.join(mainRepo, ".git", "worktrees", "feat-1");
    const wtDir = path.join(root, "wt-feat-1");
    const wtSubdir = path.join(wtDir, "src", "components");
    const relWtGitDir = path.join(mainRepo, ".git", "worktrees", "feat-rel");
    const relWtDir = path.join(root, "wt-feat-rel");
    const bareRepo = path.join(root, "bare-repo.git");
    const bareWtGitDir = path.join(bareRepo, "worktrees", "bare-wt");
    const bareWtDir = path.join(root, "wt-bare");
    const brokenWtDir = path.join(root, "wt-broken");
    const submodDir = path.join(root, "submod");

    await mkdir(wtGitDir, { recursive: true });
    await writeFile(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
    await mkdir(wtSubdir, { recursive: true });
    await writeFile(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    await mkdir(relWtGitDir, { recursive: true });
    await writeFile(path.join(relWtGitDir, "commondir"), "../..\n", "utf8");
    await mkdir(relWtDir, { recursive: true });
    await writeFile(
      path.join(relWtDir, ".git"),
      `gitdir: ${path.relative(relWtDir, relWtGitDir)}\n`,
      "utf8",
    );

    await mkdir(bareWtGitDir, { recursive: true });
    await writeFile(path.join(bareWtGitDir, "commondir"), "../..\n", "utf8");
    await mkdir(bareWtDir, { recursive: true });
    await writeFile(path.join(bareWtDir, ".git"), `gitdir: ${bareWtGitDir}\n`, "utf8");

    await mkdir(brokenWtDir, { recursive: true });
    await writeFile(path.join(brokenWtDir, ".git"), "not a gitdir pointer\n", "utf8");

    await mkdir(path.join(mainRepo, ".git", "modules", "sub"), { recursive: true });
    await mkdir(submodDir, { recursive: true });
    await writeFile(
      path.join(submodDir, ".git"),
      `gitdir: ${path.join(mainRepo, ".git", "modules", "sub")}\n`,
      "utf8",
    );

    assert.deepEqual(detectGitWorktree(wtDir), { isWorktree: true, mainRepoRoot: mainRepo });
    assert.deepEqual(detectGitWorktree(relWtDir), { isWorktree: true, mainRepoRoot: mainRepo });
    assert.deepEqual(detectGitWorktree(bareWtDir), { isWorktree: true, mainRepoRoot: null });
    assert.equal(detectGitWorktree(brokenWtDir), null);
    assert.equal(detectGitWorktree(mainRepo), null);
    assert.equal(detectGitWorktree(submodDir), null);

    // Auto-resolved project command inside worktree warns with main repo path (absolute & relative gitdir)
    const wtList = invokeCli(["project", "list", "--json"], { engineersDir, cwd: wtSubdir });
    assert.equal(wtList.code, 0);
    assert.equal(JSON.parse(wtList.stdout).projectPath, wtDir);
    assert.match(wtList.stderr, /Warning: Auto-resolved --project to git worktree/);
    assert.ok(wtList.stderr.includes(mainRepo));

    const relWtList = invokeCli(["project", "list", "--json"], { engineersDir, cwd: relWtDir });
    assert.equal(relWtList.code, 0);
    assert.match(relWtList.stderr, /Warning: Auto-resolved --project to git worktree/);
    assert.ok(relWtList.stderr.includes(mainRepo));

    // Bare repo worktree warns gracefully without crashing
    const bareWtList = invokeCli(["project", "list", "--json"], { engineersDir, cwd: bareWtDir });
    assert.equal(bareWtList.code, 0);
    assert.match(bareWtList.stderr, /Warning: Auto-resolved --project to git worktree/);

    // Submodule does NOT emit a false worktree warning
    const submodList = invokeCli(["project", "list", "--json"], { engineersDir, cwd: submodDir });
    assert.equal(submodList.code, 0);
    assert.equal(submodList.stderr, "");

    // Explicit --project suppresses the worktree warning
    const explicitWtList = invokeCli(["project", "list", "--project", wtDir, "--json"], {
      engineersDir,
      cwd: wtSubdir,
    });
    assert.equal(explicitWtList.code, 0);
    assert.equal(explicitWtList.stderr, "");

    // project set-default --none on a project without .paseo/engineers.json does NOT create one
    const noneNoFile = invokeCli(["project", "set-default", "--none", "--project", mainRepo, "--json"], {
      engineersDir,
    });
    assert.equal(noneNoFile.code, 0, noneNoFile.stderr);
    assert.equal(JSON.parse(noneNoFile.stdout).defaultSlug, null);
    assert.equal(existsSync(path.join(mainRepo, ".paseo")), false);
    assert.equal(existsSync(path.join(mainRepo, ".paseo", "engineers.json")), false);

    // project set-default --none still rejects symlinked .paseo and malformed JSON
    const symlinkProj = path.join(root, "symlink-proj");
    const realDotPaseo = path.join(root, "real-dot-paseo");
    await mkdir(symlinkProj, { recursive: true });
    await mkdir(realDotPaseo, { recursive: true });
    await symlink(realDotPaseo, path.join(symlinkProj, ".paseo"));
    const symNone = invokeCli(["project", "set-default", "--none", "--project", symlinkProj], {
      engineersDir,
    });
    assert.equal(symNone.code, 1);
    assert.match(symNone.stderr, /Refusing to access symlinked/);

    const badJsonProj = path.join(root, "bad-json-proj");
    await mkdir(path.join(badJsonProj, ".paseo"), { recursive: true });
    await writeFile(path.join(badJsonProj, ".paseo", "engineers.json"), "{broken", "utf8");
    const badNone = invokeCli(["project", "set-default", "--none", "--project", badJsonProj], {
      engineersDir,
    });
    assert.equal(badNone.code, 1);
    assert.match(badNone.stderr, /Failed to parse/);

    // Empty/non-existent/non-directory --project fails cleanly without creating folders
    const missingProj = path.join(root, "does-not-exist");
    const fileProj = path.join(root, "not-a-dir.txt");
    await writeFile(fileProj, "hi", "utf8");

    assert.equal(invokeCli(["project", "list", "--project", ""], { engineersDir }).code, 1);
    assert.equal(invokeCli(["project", "assign", "alpha", "--project", missingProj], { engineersDir }).code, 1);
    assert.equal(existsSync(missingProj), false);
    assert.equal(invokeCli(["project", "list", "--project", fileProj], { engineersDir }).code, 1);

    // Inline and file text inputs normalize CRLF, CR, BOM, and trailing whitespace identically
    const goalFile = path.join(root, "goal.txt");
    const rawText = "\uFEFFLine 1\r\nLine 2\rLine 3   \r\n\r\n";
    await writeFile(goalFile, rawText, "utf8");

    const fromInline = JSON.parse(
      invokeCli(
        ["edit", "alpha", "--goal", rawText, "--json"],
        { engineersDir },
      ).stdout,
    );
    const fromFile = JSON.parse(
      invokeCli(
        ["edit", "alpha", "--goal-file", goalFile, "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(fromInline.goal, "Line 1\nLine 2\nLine 3");
    assert.equal(fromFile.goal, fromInline.goal);

    // Empty or directory --*-file fails with clean CliError
    const emptyFileFlag = invokeCli(["edit", "alpha", "--goal-file", ""], { engineersDir });
    assert.equal(emptyFileFlag.code, 1);
    assert.match(emptyFileFlag.stderr, /Option --goal-file cannot be empty/);

    const dirFileFlag = invokeCli(["edit", "alpha", "--goal-file", mainRepo], { engineersDir });
    assert.equal(dirFileFlag.code, 1);
    assert.match(dirFileFlag.stderr, /not a regular file/);

    // Malformed engineer markdown warning routes cleanly through ctx.stderr (no console.error leak)
    await writeFile(path.join(engineersDir, "broken.md"), "no frontmatter at all\n", "utf8");
    const captured = captureSyncConsoleErrors(() =>
      invokeCli(["list", "--json"], { engineersDir }),
    );
    assert.equal(captured.errors.length, 0);
    assert.equal(captured.result.code, 0);
    assert.match(captured.result.stderr, /Warning: Skipping unreadable or malformed engineer file/);
    assert.deepEqual(JSON.parse(captured.result.stdout).map((e) => e.slug), ["alpha"]);
  });
});

test("edit/duplicate mode transitions, clearing fields, --flag=value/aliases, and prototype key guards", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-transitions-", async ({ engineersDir }) => {
    // Create via aliases and --flag=value syntax in custom mode
    const created = invokeCli(
      [
        "create",
        "--name=Alias Eng",
        "--guild=Core,QA",
        "--provider=codex",
        "--model=gpt-5.4",
        "--mode-id=full-access",
        "--thinking-option-id=high",
        "--set-option=fast_mode=true",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(created.code, 0, created.stderr);
    assert.equal(created.stderr, "");
    const createdJson = JSON.parse(created.stdout);
    assert.deepEqual(createdJson.guilds, ["Core", "QA"]);
    assert.equal(createdJson.modeId, "full-access");
    assert.equal(createdJson.thinkingOptionId, "high");

    // Clearing optional fields with empty values works on edit and duplicate
    const clearedFields = invokeCli(
      [
        "duplicate",
        "alias-eng",
        "--slug",
        "alias-cleared",
        "--guilds",
        "",
        "--mode",
        "",
        "--thinking",
        "",
        "--provider-options",
        "{}",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(clearedFields.code, 0, clearedFields.stderr);
    assert.equal(clearedFields.stderr, "");
    const clearedFieldsJson = JSON.parse(clearedFields.stdout);
    assert.deepEqual(clearedFieldsJson.guilds, []);
    assert.equal(clearedFieldsJson.modeId, "");
    assert.equal(clearedFieldsJson.thinkingOptionId, "");
    assert.deepEqual(clearedFieldsJson.providerOptions, {});

    // edit custom -> profile via --agent-profile-id=value clears stale custom fields on disk
    const toProfile = invokeCli(
      ["edit", "alias-eng", "--agent-profile-id=prof_fast", "--json"],
      { engineersDir },
    );
    assert.equal(toProfile.code, 0, toProfile.stderr);
    assert.equal(toProfile.stderr, "");
    const persistedProfile = JSON.parse(
      invokeCli(["show", "alias-eng", "--json"], { engineersDir }).stdout,
    );
    assert.equal(persistedProfile.modelConfigMode, "profile");
    assert.equal(persistedProfile.agentProfileId, "prof_fast");
    assert.equal(persistedProfile.provider, "");
    assert.equal(persistedProfile.model, "");
    assert.equal(persistedProfile.modeId, "");
    assert.equal(persistedProfile.thinkingOptionId, "");
    assert.deepEqual(persistedProfile.providerOptions, {});

    // --profile / --agent-profile-id combined with non-provider custom model flags fails across create, edit, duplicate
    for (const argv of [
      ["create", "--name", "Bad Alias", "--agent-profile-id", "prof_1", "--model", "gpt-5.4"],
      ["edit", "alias-eng", "--profile", "prof_2", "--model", "gpt-5.4"],
      ["edit", "alias-eng", "--profile", "prof_2", "--thinking", "high"],
      ["edit", "alias-eng", "--profile", "prof_2", "--set-option", "a=1"],
      ["edit", "alias-eng", "--profile", "prof_2", "--unset-option", "a"],
      ["duplicate", "alias-eng", "--slug", "bad-dup-1", "--profile", "prof_2", "--model", "gpt-5.4"],
      ["duplicate", "alias-eng", "--slug", "bad-dup-2", "--profile", "prof_2", "--thinking", "high"],
      ["duplicate", "alias-eng", "--slug", "bad-dup-3", "--profile", "prof_2", "--set-option", "a=1"],
      ["duplicate", "alias-eng", "--slug", "bad-dup-4", "--profile", "prof_2", "--unset-option", "a"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /Cannot combine --profile/);
    }

    // edit profile -> custom via --provider alone (without --clear-profile) switches mode cleanly
    const providerOnlySwitch = invokeCli(
      ["edit", "alias-eng", "--provider", "codex", "--json"],
      { engineersDir },
    );
    assert.equal(providerOnlySwitch.code, 0, providerOnlySwitch.stderr);
    assert.equal(providerOnlySwitch.stderr, "");
    const providerOnlyJson = JSON.parse(providerOnlySwitch.stdout);
    assert.equal(providerOnlyJson.modelConfigMode, "custom");
    assert.equal(providerOnlyJson.agentProfileId, "");
    assert.equal(providerOnlyJson.provider, "codex");

    // edit profile -> custom via --clear-profile + --provider + custom fields succeeds cleanly in one step
    assert.equal(
      invokeCli(["edit", "alias-eng", "--profile", "prof_fast", "--json"], { engineersDir }).code,
      0,
    );
    const oneStepCustom = invokeCli(
      [
        "edit",
        "alias-eng",
        "--clear-profile",
        "--provider",
        "codex",
        "--model",
        "gpt-5.4",
        "--mode-id",
        "read-only",
        "--thinking-option-id",
        "medium",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(oneStepCustom.code, 0, oneStepCustom.stderr);
    assert.equal(oneStepCustom.stderr, "");
    const oneStepJson = JSON.parse(oneStepCustom.stdout);
    assert.equal(oneStepJson.modelConfigMode, "custom");
    assert.equal(oneStepJson.agentProfileId, "");
    assert.equal(oneStepJson.provider, "codex");
    assert.equal(oneStepJson.model, "gpt-5.4");
    assert.equal(oneStepJson.modeId, "read-only");
    assert.equal(oneStepJson.thinkingOptionId, "medium");

    // Custom model fields without --provider warn on create and on --clear-profile, while persisting model
    const draftWithModel = invokeCli(
      ["create", "--name", "Draft Model", "--model", "gpt-5.4", "--json"],
      { engineersDir },
    );
    assert.equal(draftWithModel.code, 0);
    assert.match(draftWithModel.stderr, /Warning:/);
    assert.equal(JSON.parse(draftWithModel.stdout).model, "gpt-5.4");
    assert.equal(JSON.parse(draftWithModel.stdout).provider, "");

    assert.equal(
      invokeCli(["edit", "alias-eng", "--profile", "prof_fast", "--json"], { engineersDir }).code,
      0,
    );
    const clearedWithModel = invokeCli(
      ["edit", "alias-eng", "--clear-profile", "--model", "gpt-5.4", "--json"],
      { engineersDir },
    );
    assert.equal(clearedWithModel.code, 0);
    assert.match(clearedWithModel.stderr, /Warning:/);
    assert.equal(JSON.parse(clearedWithModel.stdout).modelConfigMode, "custom");
    assert.equal(JSON.parse(clearedWithModel.stdout).model, "gpt-5.4");

    // Subsequent unrelated edit on already-unconfigured engineer does not spam warning; duplicate does warn
    const quietEdit = invokeCli(
      ["edit", "alias-eng", "--goal", "Still drafting.", "--json"],
      { engineersDir },
    );
    assert.equal(quietEdit.code, 0);
    assert.equal(quietEdit.stderr, "");

    const dupUnconfigured = invokeCli(
      ["duplicate", "alias-eng", "--json"],
      { engineersDir },
    );
    assert.equal(dupUnconfigured.code, 0);
    assert.match(dupUnconfigured.stderr, /Warning:/);
    assert.equal(JSON.parse(dupUnconfigured.stdout).slug, "alias-eng-copy");

    // Duplicating a "*-copy" engineer increments cleanly to "-copy-2" (not "-copy-copy")
    const dupOfCopy = invokeCli(["duplicate", "alias-eng-copy", "--json"], { engineersDir });
    assert.equal(dupOfCopy.code, 0);
    assert.equal(JSON.parse(dupOfCopy.stdout).slug, "alias-eng-copy-2");
    assert.equal(JSON.parse(dupOfCopy.stdout).name, "Alias Eng Copy 2");

    // Explicit --slug collision and conflicting memory/skills flags on duplicate fail cleanly
    for (const argv of [
      ["duplicate", "alias-eng", "--slug", "alias-eng"],
      ["duplicate", "alias-eng", "--slug", "dup-mem-conflict", "--global-memory", "--no-global-memory"],
      ["duplicate", "alias-eng", "--slug", "dup-skill-conflict", "--global-skills", "--no-global-skills"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.equal(res.stdout, "");
    }

    // `--` separator passes positional slug cleanly
    const afterDashDash = invokeCli(["show", "--json", "--", "alias-eng"], { engineersDir });
    assert.equal(afterDashDash.code, 0, afterDashDash.stderr);
    assert.equal(JSON.parse(afterDashDash.stdout).slug, "alias-eng");

    // Forbidden prototype keys rejected in both --set-option and --provider-options without stdout or disk corruption
    for (const argv of [
      ["edit", "alias-eng", "--set-option", "prototype=1"],
      ["edit", "alias-eng", "--provider-options", '{"__proto__":1}'],
      ["edit", "alias-eng", "--provider-options", '{"constructor":1}'],
      ["edit", "alias-eng", "--provider-options", '{"prototype":1}'],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /Forbidden providerOptions key/);
    }
    assert.deepEqual(
      JSON.parse(invokeCli(["show", "alias-eng", "--json"], { engineersDir }).stdout).providerOptions,
      {},
    );
  });
});

test("inline role normalization, symlink refusal, set-default --none modes, and malformed-file stderr routing across commands", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-safety-", async ({ root, engineersDir, projectDir }) => {
    // Inline role sections normalize BOM, CRLF, lone CR, and trailing whitespace identically to --*-file
    const inlineCreated = invokeCli(
      [
        "create",
        "--name",
        "Alpha",
        "--provider",
        "codex",
        "--goal",
        "\uFEFFGoal 1\r\nGoal 2\rGoal 3   \r\n",
        "--job-description",
        "Job A\r\nJob B  \n",
        "--success-criteria",
        "Crit 1\rCrit 2  ",
        "--when-to-call",
        "Call 1\r\nCall 2\r\n",
        "--what-not-to-do",
        "Avoid 1\r\nAvoid 2  ",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(inlineCreated.code, 0, inlineCreated.stderr);
    const alpha = JSON.parse(inlineCreated.stdout);
    assert.equal(alpha.goal, "Goal 1\nGoal 2\nGoal 3");
    assert.equal(alpha.jobDescription, "Job A\nJob B");
    assert.equal(alpha.successCriteria, "Crit 1\nCrit 2");
    assert.equal(alpha.whenToCall, "Call 1\nCall 2");
    assert.equal(alpha.whatNotToDo, "Avoid 1\nAvoid 2");

    // Rename to reserved slash slug emits both reserved-slug and project-update warnings with pure JSON stdout
    const renameReserved = invokeCli(["edit", "alpha", "--new-slug", "plan", "--json"], {
      engineersDir,
    });
    assert.equal(renameReserved.code, 0);
    assert.equal(JSON.parse(renameReserved.stdout).slug, "plan");
    assert.match(renameReserved.stderr, /Warning:.*reserved/i);
    assert.match(renameReserved.stderr, /Warning:.*\.paseo\/engineers\.json/);

    // project set-default --none in human mode (no team file) does not create .paseo/engineers.json
    const freshProj = path.join(root, "fresh-proj");
    await mkdir(freshProj, { recursive: true });
    const noneHuman = invokeCli(["project", "set-default", "--none", "--project", freshProj], {
      engineersDir,
    });
    assert.equal(noneHuman.code, 0, noneHuman.stderr);
    assert.equal(noneHuman.stderr, "");
    assert.equal(existsSync(path.join(freshProj, ".paseo")), false);

    // project set-default --none when engineers.json exists with no default preserves file byte-for-byte
    assert.equal(
      invokeCli(["project", "assign", "plan", "--project", projectDir, "--json"], { engineersDir })
        .code,
      0,
    );
    const teamFile = path.join(projectDir, ".paseo", "engineers.json");
    const beforeNone = await readFile(teamFile, "utf8");
    const noneNoOp = invokeCli(["project", "set-default", "--none", "--project", projectDir, "--json"], {
      engineersDir,
    });
    assert.equal(noneNoOp.code, 0, noneNoOp.stderr);
    assert.equal(JSON.parse(noneNoOp.stdout).defaultSlug, null);
    assert.equal(await readFile(teamFile, "utf8"), beforeNone);

    // Symlinked engineer files (valid target & dangling) and symlinked engineers.json are refused
    const outsideMd = path.join(root, "outside.md");
    await writeFile(outsideMd, serializeEngineerMarkdown(alpha), "utf8");
    await symlink(outsideMd, path.join(engineersDir, "sym-eng.md"));
    await symlink(path.join(root, "nonexistent.md"), path.join(engineersDir, "dangling-eng.md"));

    for (const argv of [
      ["show", "sym-eng"],
      ["edit", "sym-eng", "--goal", "Nope"],
      ["delete", "sym-eng"],
      ["show", "dangling-eng"],
      ["create", "--name", "Dangling", "--slug", "dangling-eng", "--provider", "codex"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /Refusing to access symlinked/);
    }

    const symTeamProj = path.join(root, "sym-team-proj");
    await mkdir(path.join(symTeamProj, ".paseo"), { recursive: true });
    const outsideJson = path.join(root, "outside.json");
    await writeFile(outsideJson, '{"version":1,"engineers":{}}\n', "utf8");
    await symlink(outsideJson, path.join(symTeamProj, ".paseo", "engineers.json"));

    for (const argv of [
      ["project", "list", "--project", symTeamProj],
      ["project", "assign", "plan", "--project", symTeamProj],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1, `Expected exit 1 for ${argv.join(" ")}`);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /Refusing to access symlinked/);
    }

    // Malformed markdown file warning routes to ctx.stderr (never console.error) on guilds & project list too
    await writeFile(path.join(engineersDir, "corrupt.md"), "not valid yaml\n", "utf8");
    for (const argv of [
      ["guilds", "--json"],
      ["project", "list", "--project", projectDir, "--json"],
    ]) {
      const captured = captureSyncConsoleErrors(() => invokeCli(argv, { engineersDir }));
      assert.equal(captured.errors.length, 0, `console.error leaked for ${argv.join(" ")}`);
      assert.equal(captured.result.code, 0);
      assert.match(captured.result.stderr, /Warning:/);
      assert.ok(captured.result.stderr.includes("corrupt.md"));
      assert.doesNotThrow(() => JSON.parse(captured.result.stdout));
    }
  });
});

test("worktree heuristic fallback and warning across all mutating project commands", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-worktree-mut-", async ({ root, engineersDir }) => {
    invokeCli(["create", "--name", "Alpha", "--provider", "codex"], { engineersDir });

    const mainRepo = path.join(root, "main-repo");
    const wtGitDir = path.join(mainRepo, ".git", "worktrees", "feat-mut");
    const wtDir = path.join(root, "wt-mut");
    const wtSubdir = path.join(wtDir, "packages", "web");
    await mkdir(wtGitDir, { recursive: true });
    await writeFile(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
    await mkdir(wtSubdir, { recursive: true });
    await writeFile(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    // Heuristic fallback when commondir is absent under .git/worktrees/<name>, plus unknown gitdir target
    const noCommonWtDir = path.join(root, "wt-nocommon");
    await mkdir(noCommonWtDir, { recursive: true });
    await writeFile(
      path.join(noCommonWtDir, ".git"),
      `gitdir: ${path.join(mainRepo, ".git", "worktrees", "ghost")}\n`,
      "utf8",
    );
    assert.deepEqual(detectGitWorktree(noCommonWtDir), { isWorktree: true, mainRepoRoot: mainRepo });

    const unknownWtDir = path.join(root, "wt-unknown");
    await mkdir(unknownWtDir, { recursive: true });
    await writeFile(path.join(unknownWtDir, ".git"), "gitdir: /nonexistent/gitdir\n", "utf8");
    assert.deepEqual(detectGitWorktree(unknownWtDir), { isWorktree: true, mainRepoRoot: null });

    // Every mutating project subcommand warns when auto-resolved inside a worktree and keeps JSON valid
    for (const argv of [
      ["project", "assign", "alpha", "--json"],
      ["project", "set-default", "alpha", "--json"],
      ["project", "set-default", "--none", "--json"],
      ["project", "unassign", "alpha", "--json"],
    ]) {
      const res = invokeCli(argv, { engineersDir, cwd: wtSubdir });
      assert.equal(res.code, 0, `${argv.join(" ")} failed: ${res.stderr}`);
      assert.match(res.stderr, /Warning:/);
      assert.ok(res.stderr.includes(mainRepo));
      assert.equal(JSON.parse(res.stdout).projectPath, wtDir);
    }

    // Explicit --project suppresses the worktree warning on mutations too
    const explicitAssign = invokeCli(
      ["project", "assign", "alpha", "--project", wtDir, "--json"],
      { engineersDir, cwd: wtSubdir },
    );
    assert.equal(explicitAssign.code, 0);
    assert.equal(explicitAssign.stderr, "");
  });
});

test("help routing, help-vs-parser flag parity, and full CLI JSON output contracts", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-contracts-", async ({ root, engineersDir, projectDir }) => {
    const probeEngineersDir = path.join(root, "probe-engineers");
    const probeProjectDir = path.join(root, "probe-project");
    await mkdir(probeProjectDir, { recursive: true });
    // Verify each help target routes to its own Usage header and matches across --help, -h, and help subcommands
    const helpGroups = [
      {
        usage: /^Usage:\s+paseo-engineers <command> \[options\]/m,
        invocations: [[], ["--help"], ["-h"], ["help"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers list\b/m,
        invocations: [["list", "--help"], ["list", "-h"], ["help", "list"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers show <slug>/m,
        invocations: [["show", "--help"], ["show", "-h"], ["help", "show"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers create --name <name>/m,
        invocations: [["create", "--help"], ["create", "-h"], ["help", "create"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers edit <slug>/m,
        invocations: [["edit", "--help"], ["edit", "-h"], ["help", "edit"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers duplicate <source-slug>/m,
        invocations: [["duplicate", "--help"], ["duplicate", "-h"], ["help", "duplicate"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers delete <slug>/m,
        invocations: [["delete", "--help"], ["delete", "-h"], ["help", "delete"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers guilds\b/m,
        invocations: [["guilds", "--help"], ["guilds", "-h"], ["help", "guilds"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers project <subcommand>/m,
        invocations: [["project"], ["project", "--help"], ["project", "-h"], ["project", "help"], ["help", "project"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers project list\b/m,
        invocations: [["project", "list", "--help"], ["project", "help", "list"], ["help", "project", "list"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers project assign <slug>/m,
        invocations: [["project", "assign", "--help"], ["project", "help", "assign"], ["help", "project", "assign"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers project unassign <slug>/m,
        invocations: [["project", "unassign", "--help"], ["project", "help", "unassign"], ["help", "project", "unassign"]],
      },
      {
        usage: /^Usage:\s+paseo-engineers project set-default\b/m,
        invocations: [["project", "set-default", "--help"], ["project", "help", "set-default"], ["help", "project", "set-default"]],
      },
    ];

    for (const group of helpGroups) {
      let canonical = null;
      for (const argv of group.invocations) {
        const res = invokeCli(argv, { engineersDir });
        assert.equal(res.code, 0, `Expected exit 0 for ${argv.join(" ") || "<empty>"}`);
        assert.equal(res.stderr, "");
        assert.match(res.stdout, group.usage, `Wrong help output for ${argv.join(" ")}`);
        if (canonical === null) {
          canonical = res.stdout;
        } else {
          assert.equal(res.stdout, canonical, `Help mismatch for ${argv.join(" ")}`);
        }
      }
    }

    // Every documented flag and alias under Options: in each command's --help must be recognized by parseArgv
    const commandFlagChecks = [
      ["list"],
      ["show"],
      ["create"],
      ["edit"],
      ["duplicate"],
      ["delete"],
      ["guilds"],
      ["project", "list"],
      ["project", "assign"],
      ["project", "unassign"],
      ["project", "set-default"],
    ];
    for (const cmd of commandFlagChecks) {
      const helpOut = invokeCli([...cmd, "--help"], { engineersDir }).stdout;
      const optionsBlock = helpOut.split(/\nOptions:\n/)[1] ?? "";
      for (const line of optionsBlock.split("\n")) {
        const primary = line.match(/^\s+(?:-h,\s+)?(--[a-z][a-z0-9-]*)(?:\s+<[^>]+>)?/);
        if (!primary) continue;
        const expectsValue = /<[^>]+>/.test(line.slice(0, line.indexOf("  ", 4) > 0 ? line.indexOf("  ", 4) : line.length));
        const flagsToProbe = [primary[1]];
        const aliasMatch = line.match(/alias:\s*(--[a-z][a-z0-9-]*)/);
        if (aliasMatch) flagsToProbe.push(aliasMatch[1]);

        for (const flag of flagsToProbe) {
          if (flag === "--help") continue;
          const probeArgv = expectsValue ? [...cmd, flag, "probe"] : [...cmd, flag];
          const res = invokeCli(probeArgv, {
            engineersDir: probeEngineersDir,
            cwd: probeProjectDir,
          });
          assert.doesNotMatch(
            res.stderr,
            /Unknown option/,
            `Help for "${cmd.join(" ")}" documents unrecognized flag ${flag}: ${res.stderr}`,
          );
          assert.doesNotMatch(
            res.stderr,
            /does not accept a value|requires a value/,
            `Help arity mismatch for "${cmd.join(" ")}" ${flag}: ${res.stderr}`,
          );
        }
      }
    }

    // Command-specific unsupported flags stay rejected
    for (const argv of [
      ["create", "--name", "X", "--clear-profile"],
      ["create", "--name", "X", "--add-guild", "QA"],
      ["create", "--name", "X", "--remove-guild", "QA"],
      ["create", "--name", "X", "--unset-option", "k"],
      ["create", "--name", "X", "--new-slug", "y"],
      ["edit", "missing", "--slug", "y"],
      ["duplicate", "missing", "--new-slug", "y"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /Unknown option/);
    }

    // Full JSON output contracts across all global and project commands
    const created = invokeCli(
      ["create", "--name", "Schema Dev", "--guilds", "Core", "--provider", "codex", "--json"],
      { engineersDir },
    );
    assert.equal(created.code, 0, created.stderr);
    assert.equal(created.stderr, "");
    EngineerConfigSchema.parse(JSON.parse(created.stdout));

    const shown = invokeCli(["show", "schema-dev", "--json"], { engineersDir });
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.stderr, "");
    EngineerConfigSchema.parse(JSON.parse(shown.stdout));

    const edited = invokeCli(["edit", "schema-dev", "--goal", "Keep contracts valid.", "--json"], {
      engineersDir,
    });
    assert.equal(edited.code, 0, edited.stderr);
    assert.equal(edited.stderr, "");
    EngineerConfigSchema.parse(JSON.parse(edited.stdout));

    const duplicated = invokeCli(["duplicate", "schema-dev", "--json"], { engineersDir });
    assert.equal(duplicated.code, 0, duplicated.stderr);
    assert.equal(duplicated.stderr, "");
    EngineerConfigSchema.parse(JSON.parse(duplicated.stdout));

    const listedRes = invokeCli(["list", "--json"], { engineersDir });
    assert.equal(listedRes.code, 0, listedRes.stderr);
    assert.equal(listedRes.stderr, "");
    const listed = JSON.parse(listedRes.stdout);
    assert.equal(listed.length, 2);
    for (const item of listed) {
      EngineerConfigSchema.parse(item);
    }

    const guildsRes = invokeCli(["guilds", "--json"], { engineersDir });
    assert.equal(guildsRes.code, 0, guildsRes.stderr);
    assert.equal(guildsRes.stderr, "");
    assert.deepEqual(JSON.parse(guildsRes.stdout), [
      {
        name: "Core",
        slug: "core",
        engineerSlugs: ["schema-dev", "schema-dev-copy"],
        count: 2,
      },
    ]);

    const teamFile = path.join(projectDir, ".paseo", "engineers.json");
    const assignRes = invokeCli(
      ["project", "assign", "schema-dev", "--project", projectDir, "--default", "--no-project-skills", "--json"],
      { engineersDir },
    );
    assert.equal(assignRes.code, 0, assignRes.stderr);
    assert.equal(assignRes.stderr, "");
    assert.deepEqual(JSON.parse(assignRes.stdout), {
      projectPath: projectDir,
      teamFile,
      slug: "schema-dev",
      assigned: true,
      default: true,
      exists: true,
      projectSkillsEnabled: false,
    });
    ProjectTeamConfigSchema.parse(JSON.parse(await readFile(teamFile, "utf8")));

    const projListRes = invokeCli(["project", "list", "--project", projectDir, "--json"], {
      engineersDir,
    });
    assert.equal(projListRes.code, 0, projListRes.stderr);
    assert.equal(projListRes.stderr, "");
    assert.deepEqual(JSON.parse(projListRes.stdout), {
      projectPath: projectDir,
      teamFile,
      engineers: [
        {
          slug: "schema-dev",
          exists: true,
          name: "Schema Dev",
          guilds: ["Core"],
          default: true,
          projectSkillsEnabled: false,
        },
      ],
    });

    const setDefNoneRes = invokeCli(
      ["project", "set-default", "--none", "--project", projectDir, "--json"],
      { engineersDir },
    );
    assert.equal(setDefNoneRes.code, 0, setDefNoneRes.stderr);
    assert.equal(setDefNoneRes.stderr, "");
    assert.deepEqual(JSON.parse(setDefNoneRes.stdout), {
      projectPath: projectDir,
      teamFile,
      defaultSlug: null,
    });

    const unassignRes = invokeCli(
      ["project", "unassign", "schema-dev", "--project", projectDir, "--json"],
      { engineersDir },
    );
    assert.equal(unassignRes.code, 0, unassignRes.stderr);
    assert.equal(unassignRes.stderr, "");
    assert.deepEqual(JSON.parse(unassignRes.stdout), {
      projectPath: projectDir,
      teamFile,
      slug: "schema-dev",
      unassigned: true,
    });
    ProjectTeamConfigSchema.parse(JSON.parse(await readFile(teamFile, "utf8")));

    const delRes = invokeCli(["delete", "schema-dev-copy", "--json"], { engineersDir });
    assert.equal(delRes.code, 0, delRes.stderr);
    assert.equal(delRes.stderr, "");
    assert.deepEqual(JSON.parse(delRes.stdout), {
      deleted: true,
      slug: "schema-dev-copy",
    });

    // Error paths leave stdout empty and prefix stderr with Error:
    for (const argv of [
      ["show", "missing", "--json"],
      ["create", "--name", "Bad", "--profile", "p1", "--provider", "codex", "--json"],
      ["project", "set-default", "schema-dev", "--project", projectDir, "--json"],
    ]) {
      const res = invokeCli(argv, { engineersDir });
      assert.equal(res.code, 1);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /^Error:/);
    }
  });
});

test("subprocess E2E: real git worktree auto-resolution, warning/error stream separation, and exit codes", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-git-e2e-", async ({ root, engineersDir }) => {
    const mainRepo = path.join(root, "real-main");
    const wtDir = path.join(root, "real-wt");
    const wtSubdir = path.join(wtDir, "nested", "dir");
    const memDir = path.join(path.dirname(engineersDir), "memory", "plan");
    const subEnv = { PASEO_ENGINEERS_DIR: engineersDir };
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

    await Promise.all([
      mkdir(mainRepo, { recursive: true }),
      mkdir(memDir, { recursive: true }),
    ]);

    // Failing --json command via real subprocess is independent of git worktree setup; run in parallel
    const failedPromise = runSubprocessWithStdin(
      ["create", "--name", "Bad", "--profile", "p1", "--provider", "codex", "--json"],
      { env: subEnv, cwd: mainRepo },
    );

    await execFileAsync("git", ["init", "-b", "main"], { cwd: mainRepo, env: gitEnv });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "init"],
      { cwd: mainRepo, env: gitEnv },
    );
    await execFileAsync("git", ["worktree", "add", "-b", "feature/sub", wtDir], { cwd: mainRepo, env: gitEnv });
    await mkdir(wtSubdir, { recursive: true });

    // Unconfigured + reserved slug create via real subprocess: pure JSON on stdout, warnings on stderr, exit 0
    const created = await runSubprocessWithStdin(
      ["create", "--name", "Plan", "--json"],
      { env: subEnv, cwd: wtSubdir },
    );
    assert.equal(created.code, 0);
    assert.equal(JSON.parse(created.stdout).slug, "plan");
    assert.match(created.stderr, /Warning:/);
    assert.match(created.stderr, /reserved/i);

    // Real linked git worktree auto-resolution warns with mainRepo path while stdout stays pure JSON
    const assigned = await runSubprocessWithStdin(
      ["project", "assign", "plan", "--json"],
      { env: subEnv, cwd: wtSubdir },
    );
    assert.equal(assigned.code, 0);
    assert.equal(JSON.parse(assigned.stdout).projectPath, wtDir);
    assert.match(assigned.stderr, /Warning:/);
    assert.ok(assigned.stderr.includes(mainRepo));

    // Rename with existing global knowledge dir: pure JSON stdout, stderr warns with orphaned dir path, exit 0
    const renamed = await runSubprocessWithStdin(
      ["edit", "plan", "--new-slug", "planner", "--json"],
      { env: subEnv, cwd: mainRepo },
    );
    assert.equal(renamed.code, 0);
    assert.equal(JSON.parse(renamed.stdout).slug, "planner");
    assert.match(renamed.stderr, /Warning:/);
    assert.ok(renamed.stderr.includes(memDir));

    // Failing --json command via real subprocess: exit 1, empty stdout, Error: on stderr
    const failed = await failedPromise;
    assert.equal(failed.code, 1);
    assert.equal(failed.stdout, "");
    assert.match(failed.stderr, /^Error:/);
  });
});

test("CLI accepts valid slug 'constructor' across create, show, edit, and delete without crashing on prototype alias lookup", async () => {
  await withIsolatedTempDir("paseo-engineers-cli-proto-slug-", async ({ engineersDir }) => {
    const created = invokeCli(
      ["create", "--name", "Constructor", "--slug", "constructor", "--provider", "codex", "--json"],
      { engineersDir },
    );
    assert.equal(created.code, 0, created.stderr);
    assert.equal(JSON.parse(created.stdout).slug, "constructor");

    const shown = invokeCli(["show", "constructor", "--json"], { engineersDir });
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(JSON.parse(shown.stdout).name, "Constructor");

    const edited = invokeCli(["edit", "constructor", "--goal", "Build cleanly.", "--json"], { engineersDir });
    assert.equal(edited.code, 0, edited.stderr);
    assert.equal(JSON.parse(edited.stdout).goal, "Build cleanly.");

    const deleted = invokeCli(["delete", "constructor", "--json"], { engineersDir });
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(JSON.parse(deleted.stdout).deleted, true);
  });
});
});
