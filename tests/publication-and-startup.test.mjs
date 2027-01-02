import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import contribute from "../index.server.ts";
import { getWorkersDir as getCliWorkersDir, runCli } from "../scripts/factory.mjs";
import { ensureDreamRecovered } from "../server/dreaming.ts";
import { ensureJournalRecovered } from "../server/journal.ts";
import { getGlobalKnowledgeRoot, getPluginDataDir } from "../server/knowledge.ts";
import { serializeWorkerMarkdown } from "../server/markdown.ts";
import {
  getWorker,
  getWorkersDir as getStorageWorkersDir,
  invalidateWorkersCache,
  isWorkersDirWatchDegraded,
  listWorkers,
  startWatchingWorkersDir,
} from "../server/storage.ts";
import { dreamSettingsGetRpc, listProjectSummariesRpc, listWorkersRpc } from "../shared/rpc.ts";
import {
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  RoutingTimelineDataSchema,
} from "../shared/types.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeHookAgent,
  makeWorker,
} from "./helpers/mock-paseo.mjs";
import { hostTag, transpileAndLoad } from "./helpers/react-harness.mjs";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_SLUG = "PressWOW/paseo-plugin-factory";
const PACKAGE_NAME = "@presswow/factory";
const execFileAsync = promisify(execFile);
const ENV_KEYS = ["PASEO_HOME", "PASEO_FACTORY_DIR", "PASEO_FACTORY_DATA_DIR"];
const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".webm"]);
const ALLOWED_MEDIA_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS]);
const ALLOWED_REQUIREMENT_KEYS = new Set(["paseo", "app", "daemon"]);
const ALLOWED_TRANSLATION_KEYS = new Set(["name", "description", "media"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBM_SIGNATURE = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const WEB_VIDEO_CODECS = new Set(["avc1", "avc3", "vp09", "av01", "vp08"]);

const norm = (raw) => raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
const normalizeBin = (bin) =>
  bin && typeof bin === "object" && !Array.isArray(bin)
    ? Object.fromEntries(Object.keys(bin).sort().map((k) => [k, norm(String(bin[k]))]))
    : null;
const snapshotEnv = () => Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const setEnv = (patch) => {
  for (const k of ENV_KEYS) {
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  invalidateWorkersCache();
};

const collectFiles = (dirAbs, baseAbs = dirAbs) =>
  readdirSync(dirAbs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => norm(path.relative(baseAbs, path.join(e.parentPath, e.name))));

function assertSafeRelativeAssetPath(raw, label) {
  assert.ok(typeof raw === "string" && raw.trim().length > 0, `${label} must be a non-empty string`);
  assert.equal(/^https?:\/\//i.test(raw) || path.isAbsolute(raw) || raw.includes("\\"), false, `${label} must be a relative POSIX local path: "${raw}"`);
  const rel = norm(raw);
  assert.equal(rel.split("/").includes(".."), false, `${label} must not traverse parents: "${raw}"`);
  assert.doesNotMatch(rel, /(^|\/)tmp(\/|$)/i, `${label} must not reference /tmp paths: "${raw}"`);
  return rel;
}

function assertCanonicalBcp47(tag, label) {
  assert.equal(typeof tag, "string", `${label} must be a string`);
  let canonical;
  try { canonical = Intl.getCanonicalLocales(tag); } catch (err) {
    assert.fail(`${label} "${tag}" is not a valid BCP-47 tag: ${err instanceof Error ? err.message : String(err)}`);
  }
  assert.deepEqual(canonical, [tag], `${label} "${tag}" must be canonical`);
}

function inspectImage(buf, absPath) {
  const ext = path.extname(absPath).toLowerCase();
  assert.ok(buf.length > 24, `Image "${absPath}" is too small (${buf.length} bytes)`);
  if (ext === ".png") {
    assert.equal(buf.subarray(0, 8).equals(PNG_SIGNATURE), true, `Invalid PNG signature in "${absPath}"`);
    assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `Missing PNG IHDR in "${absPath}"`);
    const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
    assert.ok(width > 0 && height > 0);
    return { format: "png", width, height, bytes: buf.length };
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    assert.equal(buf[0] === 0xff && buf[1] === 0xd8, true, `Invalid JPEG SOI in "${absPath}"`);
    for (let pos = 2; pos + 9 < buf.length && buf[pos] === 0xff;) {
      const marker = buf[pos + 1], len = buf.readUInt16BE(pos + 2);
      if (marker === 0xc0 || marker === 0xc2) {
        const height = buf.readUInt16BE(pos + 5), width = buf.readUInt16BE(pos + 7);
        assert.ok(width > 0 && height > 0);
        return { format: "jpeg", width, height, bytes: buf.length };
      }
      if (len < 2) break;
      pos += 2 + len;
    }
    assert.fail(`Could not parse JPEG SOF dimensions in "${absPath}"`);
  }
  if (ext === ".webp") {
    assert.ok(buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP");
    const chunk = buf.subarray(12, 16).toString("ascii");
    let width = 0, height = 0;
    if (chunk === "VP8X") {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    } else if (chunk === "VP8L") {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    } else if (chunk === "VP8 ") {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    }
    assert.ok(width > 0 && height > 0, `Could not parse WebP dimensions in "${absPath}"`);
    return { format: "webp", width, height, bytes: buf.length };
  }
  assert.fail(`Unsupported image format "${ext}" for "${absPath}"`);
}

function parseMp4Boxes(buf, start, end) {
  const boxes = [];
  for (let pos = start; pos + 8 <= end;) {
    let size = buf.readUInt32BE(pos), hdr = 8;
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      hdr = 16;
    } else if (size === 0) size = end - pos;
    if (size < hdr || pos + size > end) break;
    boxes.push({ type, dataStart: pos + hdr, end: pos + size });
    pos += size;
  }
  return boxes;
}

function inspectVideo(buf, absPath) {
  const ext = path.extname(absPath).toLowerCase();
  assert.ok(buf.length > 64, `Video "${absPath}" is too small (${buf.length} bytes)`);
  if (ext === ".webm") {
    assert.equal(buf.subarray(0, 4).equals(WEBM_SIGNATURE), true, `Invalid WebM EBML header in "${absPath}"`);
    return { format: "webm", bytes: buf.length, fastStart: true };
  }
  if (ext !== ".mp4") assert.fail(`Unsupported video format "${ext}" for "${absPath}"`);

  const top = parseMp4Boxes(buf, 0, buf.length);
  const [ftypIdx, moovIdx, mdatIdx] = ["ftyp", "moov", "mdat"].map((t) => top.findIndex((b) => b.type === t));
  assert.ok(ftypIdx !== -1 && moovIdx !== -1 && mdatIdx !== -1, `Missing MP4 top-level boxes in "${absPath}"`);

  const moovChildren = parseMp4Boxes(buf, top[moovIdx].dataStart, top[moovIdx].end);
  const mvhd = moovChildren.find((b) => b.type === "mvhd");
  assert.ok(mvhd, `Missing MP4 mvhd atom in "${absPath}"`);
  const v1 = buf[mvhd.dataStart] === 1;
  const timescale = buf.readUInt32BE(mvhd.dataStart + (v1 ? 20 : 12));
  const durUnits = v1 ? Number(buf.readBigUInt64BE(mvhd.dataStart + 24)) : buf.readUInt32BE(mvhd.dataStart + 16);
  assert.ok(timescale > 0 && durUnits > 0, `Invalid MP4 duration in "${absPath}"`);

  let width = 0, height = 0;
  const codecs = [];
  for (const trak of moovChildren.filter((b) => b.type === "trak")) {
    const tc = parseMp4Boxes(buf, trak.dataStart, trak.end);
    const tkhd = tc.find((b) => b.type === "tkhd");
    if (tkhd) {
      const wOff = tkhd.dataStart + (buf[tkhd.dataStart] === 1 ? 88 : 76);
      if (wOff + 8 <= tkhd.end) {
        const w = buf.readUInt32BE(wOff) / 65536, h = buf.readUInt32BE(wOff + 4) / 65536;
        if (w > 0 && h > 0) { width = w; height = h; }
      }
    }
    const mdia = tc.find((b) => b.type === "mdia");
    const minf = mdia && parseMp4Boxes(buf, mdia.dataStart, mdia.end).find((b) => b.type === "minf");
    const stbl = minf && parseMp4Boxes(buf, minf.dataStart, minf.end).find((b) => b.type === "stbl");
    const stsd = stbl && parseMp4Boxes(buf, stbl.dataStart, stbl.end).find((b) => b.type === "stsd");
    if (stsd && stsd.dataStart + 16 <= stsd.end) codecs.push(buf.subarray(stsd.dataStart + 12, stsd.dataStart + 16).toString("ascii"));
  }
  return { format: "mp4", bytes: buf.length, durationSec: durUnits / timescale, width, height, codecs, fastStart: moovIdx < mdatIdx };
}

describe("publication and startup", { concurrency: true }, () => {
test("public scoped npm package identity, manifest directory invariants, and media binary/ratio checks", () => {
  const readJson = (rel) => JSON.parse(readFileSync(path.join(PLUGIN_ROOT, rel), "utf8"));
  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const manifest = readJson("paseo-plugin.json");

  // 1. Public scoped npm package identity, safety guards, and metadata.
  assert.equal(pkg.name, PACKAGE_NAME);
  assert.notEqual(pkg.private, true);
  assert.deepEqual(pkg.publishConfig, { access: "public" });
  assert.match(pkg.version, STABLE_SEMVER_RE);
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.funding, undefined);
  assert.equal(manifest.funding, undefined);
  assert.equal(existsSync(path.join(PLUGIN_ROOT, ".github/FUNDING.yml")), false);
  for (const hook of ["prepublish", "prepublishOnly", "publish", "postpublish", "prepare", "prepack", "postpack", "preinstall", "install", "postinstall"]) {
    assert.equal(pkg.scripts?.[hook], undefined, `Unexpected lifecycle script "${hook}"`);
  }
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    assert.doesNotMatch(String(cmd), /\bnpm\s+publish\b/i, `Script "${name}" must not invoke npm publish`);
  }

  assert.equal(manifest.id, "factory");
  assert.equal(manifest.name, "Factory");
  assert.ok(manifest.description?.trim() && manifest.requirements?.paseo?.trim());
  for (const reqKey of Object.keys(manifest.requirements ?? {})) assert.ok(ALLOWED_REQUIREMENT_KEYS.has(reqKey), `Unknown requirement "${reqKey}"`);
  assert.equal(pkg.homepage, `https://github.com/${REPO_SLUG}#readme`);
  assert.equal(pkg.bugs?.url, `https://github.com/${REPO_SLUG}/issues`);
  assert.deepEqual([pkg.repository?.type, pkg.repository?.url], ["git", `git+https://github.com/${REPO_SLUG}.git`]);
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]) {
    const val = pkg[field];
    assert.equal(Array.isArray(val) ? val.length : val && typeof val === "object" ? Object.keys(val).length : 0, 0, `Expected zero ${field}`);
  }
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("LICENSE"));

  const lockRoot = lock.packages?.[""];
  assert.deepEqual([lock.name, lock.version, lockRoot?.name, lockRoot?.version, lockRoot?.license], [pkg.name, pkg.version, pkg.name, pkg.version, pkg.license]);
  assert.deepEqual(normalizeBin(lockRoot?.bin), normalizeBin(pkg.bin));
  assert.deepEqual(lockRoot?.devDependencies ?? {}, pkg.devDependencies ?? {});
  assert.deepEqual(lockRoot?.dependencies ?? {}, pkg.dependencies ?? {});

  const cliRel = norm(pkg.bin?.factory ?? "");
  assert.equal(cliRel, "scripts/factory.mjs");
  const cliStat = statSync(path.join(PLUGIN_ROOT, cliRel));
  assert.equal(cliStat.isFile(), true);
  if (process.platform !== "win32") assert.notEqual(cliStat.mode & 0o111, 0);
  assert.equal(readFileSync(path.join(PLUGIN_ROOT, cliRel), "utf8").split(/\r?\n/, 1)[0], "#!/usr/bin/env node");

  for (const rel of [
    "paseo-plugin.json", "LICENSE", "OVERVIEW.md", "OVERVIEW.zh-CN.md", "index.client.tsx", "index.server.ts",
    "client", "server", "server/worker-format.mjs", "shared", "shared/slash-commands.mjs", cliRel,
    "skills", "skills/paseo-factory/SKILL.md", "skills/paseo-factory-worker-design/SKILL.md",
  ]) {
    assert.equal(existsSync(path.join(PLUGIN_ROOT, rel)), true, `Missing "${rel}"`);
  }
  assert.equal(execFileSync("git", ["ls-files", ".paseo", ".paseo-factory"], { cwd: PLUGIN_ROOT, encoding: "utf8" }).trim(), "");

  // 2. Icon invariant: square PNG >= 128x128.
  const iconRel = assertSafeRelativeAssetPath(manifest.icon, "manifest.icon");
  assert.equal(path.extname(iconRel).toLowerCase(), ".png");
  const iconAbs = path.join(PLUGIN_ROOT, iconRel);
  assert.equal(statSync(iconAbs).isFile(), true);
  const iconInfo = inspectImage(readFileSync(iconAbs), iconAbs);
  assert.ok(iconInfo.width === iconInfo.height && iconInfo.width >= 128);

  // 3. Translations contract (structural BCP-47 keys and allowed fields).
  assert.ok(manifest.translations && typeof manifest.translations === "object" && !Array.isArray(manifest.translations));
  for (const [tag, loc] of Object.entries(manifest.translations)) {
    assertCanonicalBcp47(tag, "manifest.translations key");
    assert.notEqual(tag, "en");
    assert.ok(loc && typeof loc === "object" && !Array.isArray(loc));
    for (const field of Object.keys(loc)) assert.ok(ALLOWED_TRANSLATION_KEYS.has(field), `Unexpected key "${field}" in translations["${tag}"]`);
  }
  const zhTranslation = manifest.translations["zh-CN"];
  assert.equal(zhTranslation?.name, "Factory");
  assert.ok(zhTranslation?.description?.trim());

  // 4. Media contract for default (en) and localized translations (read each asset buffer once).
  const referencedAssets = new Set([iconRel]);
  function validateMediaList(mediaList, label) {
    assert.ok(Array.isArray(mediaList) && mediaList.length > 0, `${label} must be non-empty`);
    let imageCount = 0, videoCount = 0;
    const slotMeta = mediaList.map((rawRef, index) => {
      const rel = assertSafeRelativeAssetPath(rawRef, `${label}[${index}]`);
      const ext = path.extname(rel).toLowerCase();
      assert.ok(ALLOWED_MEDIA_EXTS.has(ext), `${label}[${index}] unsupported ext "${ext}"`);
      const abs = path.join(PLUGIN_ROOT, rel);
      assert.equal(statSync(abs).isFile(), true, `Missing media asset "${rel}"`);
      referencedAssets.add(rel);
      const buf = readFileSync(abs);
      if (index === 0) assert.ok(IMAGE_EXTS.has(ext), `${label}[0] hero must be a raster image`);
      if (IMAGE_EXTS.has(ext)) {
        imageCount += 1;
        const info = inspectImage(buf, abs);
        assert.ok(info.width >= 960 && info.height >= 600, `${label}[${index}] resolution too small`);
        if (index === 0) assert.ok(Math.abs(info.width / info.height - 1.6) <= 0.008, `${label}[0] hero must be 16:10`);
      } else {
        videoCount += 1;
        const info = inspectVideo(buf, abs);
        assert.ok(info.bytes <= 10 * 1024 * 1024, `${label}[${index}] video exceeds 10 MB`);
        if (info.format === "mp4") {
          assert.ok(info.durationSec >= 18 && info.durationSec <= 35);
          assert.ok(info.width >= 960 && info.height >= 600);
          assert.ok(info.codecs.some((c) => WEB_VIDEO_CODECS.has(c)));
          assert.equal(info.fastStart, true);
        }
      }
      return { rel, ext, buf };
    });
    assert.ok(imageCount >= 5 && videoCount >= 1);
    return slotMeta;
  }

  const enMedia = validateMediaList(manifest.media, "manifest.media");
  const zhMedia = validateMediaList(zhTranslation.media, 'manifest.translations["zh-CN"].media');
  assert.equal(zhMedia.length, enMedia.length);
  for (let i = 0; i < enMedia.length; i += 1) {
    assert.equal(zhMedia[i].ext, enMedia[i].ext);
    assert.notEqual(zhMedia[i].rel, enMedia[i].rel);
    assert.equal(zhMedia[i].buf.equals(enMedia[i].buf), false);
  }
  for (const [tag, loc] of Object.entries(manifest.translations)) {
    if (tag !== "zh-CN" && Array.isArray(loc?.media)) validateMediaList(loc.media, `manifest.translations["${tag}"].media`);
  }

  // 5. Zero unreferenced files in assets/ and Paseo Plugin Directory OVERVIEW*.md publishing invariants.
  assert.deepEqual(collectFiles(path.join(PLUGIN_ROOT, "assets"), PLUGIN_ROOT).filter((rel) => !referencedAssets.has(rel)).sort(), []);
  const overviewFiles = readdirSync(PLUGIN_ROOT).filter((n) => /^OVERVIEW(?:\..+)?\.md$/.test(n)).sort();
  assert.ok(overviewFiles.includes("OVERVIEW.md") && overviewFiles.includes("OVERVIEW.zh-CN.md"));
  for (const name of overviewFiles) {
    const localeMatch = name.match(/^OVERVIEW\.(.+)\.md$/);
    if (localeMatch) {
      assertCanonicalBcp47(localeMatch[1], `${name} locale suffix`);
      assert.notEqual(localeMatch[1], "en");
    }
    const content = readFileSync(path.join(PLUGIN_ROOT, name), "utf8");
    assert.ok(content.trim().length > 0, `${name} must be non-empty`);
    for (const [re, msg] of [
      [/\b(?:paseo plugin (?:add|install)|npm (?:install|i|add|exec)|pnpm add|yarn add|npx)\b/i, "must not contain installation commands"],
      [/shields\.io|badge\.svg/i, "must not contain badge image links"],
      [/!\[[^\]]*\]\([^)]+\.svg(?:[?#][^)]*)?\)/i, "must not embed SVG images"],
    ]) {
      assert.doesNotMatch(content, re, `${name} ${msg}`);
    }
  }
});

test("client entrypoint registers expected Factory UI contribution IDs and tears down cleanly", async () => {
  const registered = {
    screens: [],
    settings: [],
    sidebar: [],
    panels: [],
    newWorkspaceItems: [],
    composerItems: [],
    composerPills: [],
    timelineRenderers: [],
    commands: [],
  };
  let disposedSyncHub = false;
  let cleanedUpHeaderButtons = false;
  let cleanedUpSlashCommands = false;

  const { default: contributeClient } = transpileAndLoad("index.client.tsx", {
    "react/jsx-runtime": {
      Fragment: Symbol("Fragment"),
      jsx: (type, props) => ({ type, props: props ?? {} }),
      jsxs: (type, props) => ({ type, props: props ?? {} }),
    },
    "@getpaseo/plugin/client/ui": {
      SettingsAction: hostTag("SettingsAction"),
      SettingsCard: hostTag("SettingsCard"),
      SettingsSection: hostTag("SettingsSection"),
      SidebarRow: hostTag("SidebarRow"),
    },
    "./client/composer-worker-picker": { createComposerWorkerPicker: () => () => null },
    "./client/context-drift-notice": { createContextDriftPill: () => () => null },
    "./client/factory-screen": { FactoryScreen: () => null },
    "./client/factory-workspace-panel": { FactoryWorkspacePanel: () => null },
    "./client/host-data": {
      createFactorySyncHub: () => ({
        subscribe: () => () => {},
        dispose: () => { disposedSyncHub = true; },
      }),
      withFactorySyncHub: (_hub, Comp) => Comp,
    },
    "./client/i18n": {
      messages: { message: (key) => ({ key }) },
      useFactoryTranslation: () => ({ locale: "en", t: (k) => k }),
    },
    "./client/project-context-store": { NewWorkspaceProjectTracker: () => null },
    "./client/routing-timeline-item": { createRoutingTimelineItem: () => () => null },
    "./client/slash-commands": {
      registerFactorySlashCommands: () => () => { cleanedUpSlashCommands = true; },
    },
    "./client/workforce-composer-pill": { createWorkforceComposerPill: () => () => null },
    "./client/workspace-header-factory": {
      registerWorkspaceFactoryHeaderButtons: () => () => { cleanedUpHeaderButtons = true; },
    },
    "./shared/types": {
      ROUTING_TIMELINE_KIND,
      ROUTING_TIMELINE_VERSION,
      RoutingTimelineDataSchema,
    },
  });

  const client = {
    addScreen: (spec) => { registered.screens.push(spec.id); return () => {}; },
    addSettingsScreen: (spec) => { registered.settings.push(spec.id); return () => {}; },
    addSidebarHeaderItem: (spec) => { registered.sidebar.push(spec.id); return () => {}; },
    addWorkspacePanel: (spec) => { registered.panels.push(spec.id); return () => {}; },
    addNewWorkspaceItem: (spec) => { registered.newWorkspaceItems.push(spec.id); return () => {}; },
    addComposerItem: (spec) => { registered.composerItems.push(spec.id); return () => {}; },
    addComposerPillItem: (spec) => { registered.composerPills.push(spec.id); return () => {}; },
    addTimelineRenderer: (spec) => { registered.timelineRenderers.push(spec.kind); return () => {}; },
    addCommandCenterItem: (spec) => { registered.commands.push(spec.id); return () => {}; },
    openScreen: () => {},
  };

  const dispose = contributeClient(client);
  assert.deepEqual(registered, {
    screens: ["factory"],
    settings: ["general"],
    sidebar: ["factory"],
    panels: ["factory"],
    newWorkspaceItems: ["project-tracker"],
    composerItems: ["worker-picker"],
    composerPills: ["workforce-pill", "context-drift"],
    timelineRenderers: [ROUTING_TIMELINE_KIND],
    commands: ["open-factory", "open-workspace-factory"],
  });

  await dispose();
  assert.equal(disposedSyncHub, true);
  assert.equal(cleanedUpHeaderButtons, true);
  assert.equal(cleanedUpSlashCommands, true);
});

describe("process env and watcher isolation", { concurrency: 1 }, () => {
test("CLI and server env path parity across PASEO_HOME, PASEO_FACTORY_DIR, and PASEO_FACTORY_DATA_DIR", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "factory-env-")));
  const prevEnv = snapshotEnv(), prevCwd = process.cwd();
  const defaultHome = path.join(os.homedir(), ".paseo");
  try {
    process.chdir(root);
    const cases = [
      [{}, path.join(defaultHome, "factory", "workers"), path.join(defaultHome, "plugin-data", "factory")],
      [{ PASEO_HOME: "   ", PASEO_FACTORY_DIR: "   ", PASEO_FACTORY_DATA_DIR: "   " }, path.join(defaultHome, "factory", "workers"), path.join(defaultHome, "plugin-data", "factory")],
      [{ PASEO_HOME: "  ./rel-paseo  " }, path.join(path.resolve("./rel-paseo"), "factory", "workers"), path.join(path.resolve("./rel-paseo"), "plugin-data", "factory")],
      [{ PASEO_HOME: "../rel-paseo" }, path.join(path.resolve("../rel-paseo"), "factory", "workers"), path.join(path.resolve("../rel-paseo"), "plugin-data", "factory")],
      [{ PASEO_HOME: "./base-home", PASEO_FACTORY_DIR: "  ./rel-workers  " }, path.resolve("./rel-workers"), path.join(path.resolve("./base-home"), "plugin-data", "factory")],
      [{ PASEO_HOME: "./base-home", PASEO_FACTORY_DATA_DIR: "  ./rel-data  " }, path.join(path.resolve("./base-home"), "factory", "workers"), path.resolve("./rel-data")],
    ];
    for (const [patch, expWorkers, expData] of cases) {
      setEnv(patch);
      const storageDir = getStorageWorkersDir();
      assert.ok(path.isAbsolute(storageDir) && storageDir === expWorkers);
      assert.equal(getCliWorkersDir(process.env), expWorkers);
      assert.equal(getGlobalKnowledgeRoot(), path.dirname(expWorkers));
      assert.equal(getPluginDataDir(), expData);
    }
    let stdout = "", stderr = "";
    const code = runCli(["list", "--json"], {
      env: { PASEO_HOME: "  ./empty-home  ", PASEO_FACTORY_DIR: "   " },
      cwd: root,
      stdout: { write: (s) => { stdout += String(s); } },
      stderr: { write: (s) => { stderr += String(s); } },
    });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), []);
    assert.equal(existsSync(path.join(root, "empty-home")), false);
  } finally {
    process.chdir(prevCwd);
    setEnv(prevEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("clean host startup on a fresh non-existent PASEO_HOME serves defaults, handles hooks safely, and tears down cleanly", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "factory-clean-")));
  const freshHome = path.join(root, "uninitialized", "paseo-home");
  const prevEnv = snapshotEnv();
  let cleanup = null;
  try {
    assert.equal(existsSync(freshHome), false);
    setEnv({ PASEO_HOME: freshHome });
    const mock = createMockPaseo({ projects: [], workspaces: [], agents: [], agentProfiles: [], providerSnapshot: [] });
    const server = createMockPluginServer();
    cleanup = contribute(server);
    await Promise.all([ensureJournalRecovered(), ensureDreamRecovered()]);

    assert.equal(existsSync(path.join(freshHome, "factory", "skills", "_shared")), false);
    assert.deepEqual(listWorkersRpc.output.parse(await server.invokeRpc(listWorkersRpc, {}, { paseo: mock.paseo })), {
      workers: [],
      storageDir: path.join(freshHome, "factory", "workers"),
    });
    assert.deepEqual(listProjectSummariesRpc.output.parse(await server.invokeRpc(listProjectSummariesRpc, {}, { paseo: mock.paseo })), { summaries: [] });
    assert.deepEqual(dreamSettingsGetRpc.output.parse(await server.invokeRpc(dreamSettingsGetRpc, {}, { paseo: mock.paseo })), { config: { mode: "inherit" }, revision: null });

    const openRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a_clean", workspaceId: null, provider: "synth-empty", cwd: root,
          reason: "create", purpose: "interactive", background: false, labels: {}, metadata: {},
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(openRes.appendSystemPrompt, undefined);
    assert.equal(openRes.tools.length, 6);

    const hookAgent = makeHookAgent({ workspaceId: null, cwd: root });
    await server.invokeHook("agent.turn.before", { agent: hookAgent, turnId: "t1" }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.after", { agent: hookAgent, turnId: "t1" }, { paseo: mock.paseo });
    assert.deepEqual([mock.calls.agentsCreate.length, mock.calls.agentsSend.length], [0, 0]);

    await cleanup();
    cleanup = null;
    assert.equal(server.hookCount(), 0);
  } finally {
    if (cleanup) await cleanup();
    setEnv(prevEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("fs.watch EMFILE and watcher errors invalidate cache and bypass stale reads until stop()", async () => {
  const env = await createTempEnv("factory-watch-err-");
  const noop = { write: () => {} };
  const extPath = path.join(env.workersDir, "ext-worker.md");
  let stop = null;
  try {
    const startCapture = await captureConsoleErrors(() => {
      stop = startWatchingWorkersDir({ watch: () => { throw Object.assign(new Error("simulated EMFILE"), { code: "EMFILE" }); } });
    });
    assert.match(startCapture.errors.flat().join(" "), /Could not watch workers directory/);
    assert.equal(isWorkersDirWatchDegraded(env.workersDir), true);
    assert.deepEqual(await listWorkers(), []);
    assert.equal(await getWorker("ext-worker"), null);

    assert.equal(runCli(["create", "--name", "Ext Worker", "--goal", "v1", "--json"], { workersDir: env.workersDir, stdout: noop, stderr: noop }), 0);
    assert.deepEqual((await listWorkers()).map((w) => [w.slug, w.goal]), [["ext-worker", "v1"]]);
    assert.equal((await getWorker("ext-worker"))?.goal, "v1");

    await writeFile(extPath, serializeWorkerMarkdown(makeWorker({ slug: "ext-worker", name: "Ext Worker", goal: "v2" })), "utf8");
    assert.equal((await listWorkers())[0]?.goal, "v2");
    assert.equal((await getWorker("ext-worker"))?.goal, "v2");
    stop();
    stop = null;
    assert.equal(isWorkersDirWatchDegraded(env.workersDir), false);

    let closed = false;
    const fakeWatcher = Object.assign(new EventEmitter(), { close() { closed = true; throw new Error("close failure"); } });
    stop = startWatchingWorkersDir({ watch: () => fakeWatcher });
    assert.equal(isWorkersDirWatchDegraded(env.workersDir), false);
    assert.equal((await listWorkers())[0]?.goal, "v2");
    assert.equal((await getWorker("ext-worker"))?.goal, "v2");

    const errCapture = await captureConsoleErrors(() => { fakeWatcher.emit("error", new Error("runtime watch failure")); });
    assert.match(errCapture.errors.flat().join(" "), /Workers directory watcher error/);
    assert.equal(closed, true);
    assert.equal(isWorkersDirWatchDegraded(env.workersDir), true);

    await writeFile(extPath, serializeWorkerMarkdown(makeWorker({ slug: "ext-worker", name: "Ext Worker", goal: "v3" })), "utf8");
    assert.equal((await listWorkers())[0]?.goal, "v3");
    assert.equal((await getWorker("ext-worker"))?.goal, "v3");
    await unlink(extPath);
    assert.deepEqual(await listWorkers(), []);
    assert.equal(await getWorker("ext-worker"), null);
    assert.doesNotThrow(() => stop());
    stop = null;
    assert.equal(isWorkersDirWatchDegraded(env.workersDir), false);
  } finally {
    if (stop) stop();
    await env.cleanup();
  }
});
});

test("real npm pack tarball strictly allowlists packaged files, extracts standalone, and executes CLI without node_modules", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "factory-pkg-cli-")));
  const packDir = path.join(root, "tarballs"), extractDir = path.join(root, "extracted");
  const installedDir = path.join(extractDir, "package"), binDir = path.join(root, "bin");
  const symlinkBin = path.join(binDir, "factory"), paseoHome = path.join(root, "paseo-home");
  const repoDir = path.join(root, "sample-repo");

  try {
    const pkg = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "paseo-plugin.json"), "utf8"));
    await Promise.all([mkdir(packDir, { recursive: true }), mkdir(extractDir, { recursive: true })]);

    const { stdout: packOut } = await execFileAsync(
      "npm",
      ["pack", "--ignore-scripts", "--pack-destination", packDir, "--json"],
      {
        cwd: PLUGIN_ROOT,
        env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false" },
        encoding: "utf8",
      },
    );
    const parsedPack = JSON.parse(packOut);
    const packEntry = Array.isArray(parsedPack) ? parsedPack[0] : parsedPack[pkg.name] ?? Object.values(parsedPack)[0];
    assert.ok(packEntry && Array.isArray(packEntry.files));
    assert.deepEqual([packEntry.name, packEntry.version], [pkg.name, pkg.version]);
    assert.ok(typeof packEntry.size === "number" && packEntry.size > 0 && packEntry.size < 25 * 1024 * 1024);

    const overviewFiles = readdirSync(PLUGIN_ROOT).filter((n) => /^OVERVIEW(?:\..+)?\.md$/.test(n));
    const expectedPacked = new Set([
      "package.json", "paseo-plugin.json", "LICENSE", "README.md", "index.client.tsx", "index.server.ts",
      ...overviewFiles,
      ...Object.values(pkg.bin ?? {}).map((p) => norm(String(p))),
      norm(manifest.icon),
      ...(manifest.media ?? []).map(norm),
      ...Object.values(manifest.translations ?? {}).flatMap((tr) => (tr?.media ?? []).map(norm)),
      ...["client", "server", "shared", "skills"].flatMap((d) => collectFiles(path.join(PLUGIN_ROOT, d), PLUGIN_ROOT)),
    ]);
    assert.deepEqual([...new Set(packEntry.files.map((f) => norm(f.path)))].sort(), [...expectedPacked].sort());

    const tarballPath = path.join(packDir, packEntry.filename);
    assert.equal(existsSync(tarballPath), true);
    await execFileAsync("tar", ["-xzf", tarballPath, "-C", extractDir]);

    assert.equal(existsSync(path.join(installedDir, "node_modules")), false);
    for (const rel of ["LICENSE", "paseo-plugin.json", "skills/paseo-factory/SKILL.md", "skills/paseo-factory-worker-design/SKILL.md", ...overviewFiles]) {
      assert.equal(existsSync(path.join(installedDir, rel)), true, `Extracted tarball missing "${rel}"`);
    }
    const installedCli = path.join(installedDir, norm(pkg.bin.factory));
    assert.equal(existsSync(installedCli), true);
    if (process.platform !== "win32") assert.notEqual(statSync(installedCli).mode & 0o111, 0);

    await Promise.all([mkdir(binDir, { recursive: true }), mkdir(path.join(repoDir, ".git"), { recursive: true })]);
    await symlink(installedCli, symlinkBin);
    const subEnv = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` };
    for (const k of ENV_KEYS) delete subEnv[k];
    subEnv.PASEO_HOME = paseoHome;

    const runner = process.platform === "win32" ? process.execPath : symlinkBin;
    const prefix = process.platform === "win32" ? [symlinkBin] : [];
    const [helpRes, createRes] = await Promise.all([
      execFileAsync(process.execPath, [symlinkBin, "--help"], { cwd: repoDir, env: subEnv }),
      execFileAsync(runner, [...prefix, "create", "--name", "Installed Agent", "--provider", "codex", "--json"], { cwd: repoDir, env: subEnv }),
    ]);
    assert.equal(helpRes.stderr, "");
    assert.match(helpRes.stdout, /^Usage:\n\s+factory <command>/m);
    assert.equal(createRes.stderr, "");
    assert.equal(JSON.parse(createRes.stdout).slug, "installed-agent");

    const assignRes = await execFileAsync(runner, [...prefix, "project", "assign", "installed-agent", "--default", "--json"], { cwd: repoDir, env: subEnv });
    assert.equal(assignRes.stderr, "");
    assert.equal(JSON.parse(assignRes.stdout).default, true);

    const listRes = await execFileAsync(runner, [...prefix, "project", "list", "--json"], { cwd: repoDir, env: subEnv });
    assert.equal(listRes.stderr, "");
    const listed = JSON.parse(listRes.stdout);
    assert.equal(listed.projectPath, repoDir);
    assert.equal(listed.workers.length, 1);
    assert.deepEqual([listed.workers[0].slug, listed.workers[0].exists], ["installed-agent", true]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
});
