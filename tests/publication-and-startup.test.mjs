import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import contribute from "../index.server.ts";
import { getEngineersDir as getCliEngineersDir, runCli } from "../scripts/paseo-engineers.mjs";
import { ensureDreamRecovered } from "../server/dreaming.ts";
import { ensureJournalRecovered } from "../server/journal.ts";
import { getGlobalKnowledgeRoot, getPluginDataDir } from "../server/knowledge.ts";
import { serializeEngineerMarkdown } from "../server/markdown.ts";
import { BUILTIN_SKILL_CREATOR_ID, ensureBuiltinSkillsSeeded } from "../server/skills.ts";
import {
  getEngineer,
  getEngineersDir as getStorageEngineersDir,
  invalidateEngineersCache,
  isEngineersDirWatchDegraded,
  listEngineers,
  startWatchingEngineersDir,
} from "../server/storage.ts";
import {
  dreamSettingsGetRpc,
  knowledgeListRpc,
  listEngineersRpc,
  listProjectSummariesRpc,
} from "../shared/rpc.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeEngineer,
  makeHookAgent,
} from "./helpers/mock-paseo.mjs";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const execFileAsync = promisify(execFile);
const ENV_KEYS = ["PASEO_HOME", "PASEO_ENGINEERS_DIR", "PASEO_ENGINEERS_DATA_DIR"];

const norm = (raw) => raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

const normalizeBin = (bin) =>
  bin && typeof bin === "object" && !Array.isArray(bin)
    ? Object.fromEntries(Object.keys(bin).sort().map((k) => [k, norm(String(bin[k]))]))
    : null;

const snapshotEnv = () => Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function setEnv(patch) {
  for (const k of ENV_KEYS) {
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  invalidateEngineersCache();
}

const CJK_RE = /[\u4e00-\u9fff]/;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".webm"]);
const ALLOWED_MEDIA_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS]);
const ALLOWED_REQUIREMENT_KEYS = new Set(["paseo", "app", "daemon"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBM_SIGNATURE = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const WEB_VIDEO_CODECS = new Set(["avc1", "avc3", "vp09", "av01", "vp08"]);

function assertSafeRelativeAssetPath(raw, label) {
  assert.equal(typeof raw, "string", `${label} must be a string`);
  assert.ok(raw.trim().length > 0, `${label} must be non-empty`);
  assert.equal(/^https?:\/\//i.test(raw), false, `${label} should be a local package asset, got URL "${raw}"`);
  assert.equal(path.isAbsolute(raw), false, `${label} must be relative, got "${raw}"`);
  assert.equal(raw.includes("\\"), false, `${label} must use POSIX slashes, got "${raw}"`);
  const rel = norm(raw);
  assert.equal(rel.split("/").includes(".."), false, `${label} must not traverse parents: "${raw}"`);
  assert.doesNotMatch(rel, /(^|\/)tmp(\/|$)/i, `${label} must not reference /tmp paths: "${raw}"`);
  return rel;
}

function assertCanonicalBcp47(tag, label) {
  assert.equal(typeof tag, "string", `${label} must be a string`);
  let canonical;
  try {
    canonical = Intl.getCanonicalLocales(tag);
  } catch (err) {
    assert.fail(`${label} "${tag}" is not a valid BCP-47 language tag: ${err instanceof Error ? err.message : String(err)}`);
  }
  assert.equal(canonical.length, 1, `${label} "${tag}" must resolve to one canonical tag`);
  assert.equal(canonical[0], tag, `${label} "${tag}" must be canonical (expected "${canonical[0]}")`);
}

function inspectImage(absPath) {
  const buf = readFileSync(absPath);
  const ext = path.extname(absPath).toLowerCase();
  assert.ok(buf.length > 24, `Image "${absPath}" is too small (${buf.length} bytes)`);

  if (ext === ".png") {
    assert.equal(buf.subarray(0, 8).equals(PNG_SIGNATURE), true, `Invalid PNG signature in "${absPath}"`);
    assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `Missing PNG IHDR chunk in "${absPath}"`);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    assert.ok(width > 0 && height > 0, `Invalid PNG dimensions ${width}x${height} in "${absPath}"`);
    return { format: "png", width, height, bytes: buf.length };
  }

  if (ext === ".jpg" || ext === ".jpeg") {
    assert.equal(buf[0] === 0xff && buf[1] === 0xd8, true, `Invalid JPEG SOI marker in "${absPath}"`);
    let pos = 2;
    while (pos + 9 < buf.length) {
      if (buf[pos] !== 0xff) break;
      const marker = buf[pos + 1];
      const len = buf.readUInt16BE(pos + 2);
      if (marker === 0xc0 || marker === 0xc2) {
        const height = buf.readUInt16BE(pos + 5);
        const width = buf.readUInt16BE(pos + 7);
        assert.ok(width > 0 && height > 0, `Invalid JPEG dimensions ${width}x${height} in "${absPath}"`);
        return { format: "jpeg", width, height, bytes: buf.length };
      }
      if (len < 2) break;
      pos += 2 + len;
    }
    assert.fail(`Could not parse JPEG SOF dimensions in "${absPath}"`);
  }

  if (ext === ".webp") {
    assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF", `Invalid WebP RIFF header in "${absPath}"`);
    assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP", `Invalid WebP signature in "${absPath}"`);
    const chunk = buf.subarray(12, 16).toString("ascii");
    let width = 0;
    let height = 0;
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
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + hdr, end: pos + size });
    pos += size;
  }
  return boxes;
}

function inspectVideo(absPath) {
  const buf = readFileSync(absPath);
  const ext = path.extname(absPath).toLowerCase();
  assert.ok(buf.length > 64, `Video "${absPath}" is too small (${buf.length} bytes)`);

  if (ext === ".webm") {
    assert.equal(buf.subarray(0, 4).equals(WEBM_SIGNATURE), true, `Invalid WebM EBML header in "${absPath}"`);
    return { format: "webm", bytes: buf.length, fastStart: true };
  }

  if (ext === ".mp4") {
    const top = parseMp4Boxes(buf, 0, buf.length);
    const ftypIndex = top.findIndex((b) => b.type === "ftyp");
    const moovIndex = top.findIndex((b) => b.type === "moov");
    const mdatIndex = top.findIndex((b) => b.type === "mdat");
    assert.notEqual(ftypIndex, -1, `Missing MP4 ftyp box in "${absPath}"`);
    assert.notEqual(moovIndex, -1, `Missing MP4 moov box in "${absPath}"`);
    assert.notEqual(mdatIndex, -1, `Missing MP4 mdat box in "${absPath}"`);

    const moov = top[moovIndex];
    const moovChildren = parseMp4Boxes(buf, moov.dataStart, moov.end);
    const mvhd = moovChildren.find((b) => b.type === "mvhd");
    assert.ok(mvhd, `Missing MP4 mvhd atom in "${absPath}"`);
    const mvhdVer = buf[mvhd.dataStart];
    const timescale = mvhdVer === 1 ? buf.readUInt32BE(mvhd.dataStart + 20) : buf.readUInt32BE(mvhd.dataStart + 12);
    const durUnits = mvhdVer === 1
      ? Number(buf.readBigUInt64BE(mvhd.dataStart + 24))
      : buf.readUInt32BE(mvhd.dataStart + 16);
    assert.ok(timescale > 0 && durUnits > 0, `Invalid MP4 duration metadata in "${absPath}"`);
    const durationSec = durUnits / timescale;

    let width = 0;
    let height = 0;
    const codecs = [];
    for (const trak of moovChildren.filter((b) => b.type === "trak")) {
      const tc = parseMp4Boxes(buf, trak.dataStart, trak.end);
      const tkhd = tc.find((b) => b.type === "tkhd");
      if (tkhd) {
        const ver = buf[tkhd.dataStart];
        const wOff = tkhd.dataStart + (ver === 1 ? 88 : 76);
        if (wOff + 8 <= tkhd.end) {
          const w = buf.readUInt32BE(wOff) / 65536;
          const h = buf.readUInt32BE(wOff + 4) / 65536;
          if (w > 0 && h > 0) {
            width = w;
            height = h;
          }
        }
      }
      const mdia = tc.find((b) => b.type === "mdia");
      const minf = mdia && parseMp4Boxes(buf, mdia.dataStart, mdia.end).find((b) => b.type === "minf");
      const stbl = minf && parseMp4Boxes(buf, minf.dataStart, minf.end).find((b) => b.type === "stbl");
      const stsd = stbl && parseMp4Boxes(buf, stbl.dataStart, stbl.end).find((b) => b.type === "stsd");
      if (stsd && stsd.dataStart + 16 <= stsd.end) {
        codecs.push(buf.subarray(stsd.dataStart + 12, stsd.dataStart + 16).toString("ascii"));
      }
    }

    return {
      format: "mp4",
      bytes: buf.length,
      durationSec,
      width,
      height,
      codecs,
      fastStart: moovIndex < mdatIndex,
    };
  }

  assert.fail(`Unsupported video format "${ext}" for "${absPath}"`);
}

function sha256File(absPath) {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function collectFilesRecursive(dirAbs, baseAbs = dirAbs) {
  const out = [];
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const abs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(abs, baseAbs));
    } else if (entry.isFile()) {
      out.push(norm(path.relative(baseAbs, abs)));
    }
  }
  return out;
}

function assertMarkdownLocalLinksExist(relPath, content) {
  const localTargets = [];
  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawTarget = match[1].replace(/^<|>$/g, "");
    if (/^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const withoutFragment = rawTarget.split("#")[0];
    if (!withoutFragment) continue;
    localTargets.push(withoutFragment);
  }
  for (const target of localTargets) {
    const resolved = path.resolve(PLUGIN_ROOT, target);
    assert.equal(
      resolved === PLUGIN_ROOT || resolved.startsWith(PLUGIN_ROOT + path.sep),
      true,
      `${relPath} link "${target}" escapes repository root`,
    );
    assert.equal(existsSync(resolved), true, `${relPath} references missing local path "${target}"`);
  }
  return localTargets;
}

function validateOverviewDocument(relPath, content) {
  assert.ok(content.trim().length > 0, `${relPath} must be non-empty`);
  assert.doesNotMatch(
    content,
    /\b(?:paseo plugin add|npm install|npm i)\b/i,
    `${relPath} must not contain installation commands rejected by Paseo's validator`,
  );
  assert.doesNotMatch(
    content,
    /shields\.io|badge\.svg/i,
    `${relPath} must not contain badge image links`,
  );
  assert.doesNotMatch(
    content,
    /^##\s+(?:changelog|license|installation|更新日志|许可证|安装)\s*$/im,
    `${relPath} must not include Changelog, License, or Installation sections`,
  );
  assert.doesNotMatch(
    content,
    /(^|[\s`("'])\/tmp\//i,
    `${relPath} must not contain /tmp/ paths`,
  );
  assert.doesNotMatch(
    content,
    /!\[[^\]]*\]\([^)]+\.svg(?:[?#][^)]*)?\)/i,
    `${relPath} must not embed SVG images`,
  );
  assertMarkdownLocalLinksExist(relPath, content);
}

const ALLOWED_TRANSLATION_KEYS = new Set(["name", "description", "media"]);

test("package.json private guard, manifest directory invariants, media binary/ratio checks, OVERVIEW*.md validator, and README links", () => {
  const readJson = (rel) => JSON.parse(readFileSync(path.join(PLUGIN_ROOT, rel), "utf8"));
  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const manifest = readJson("paseo-plugin.json");

  // 1. npm safety guards (publish intentionally disabled for this round) and metadata.
  assert.equal(pkg.private, true);
  assert.equal(pkg.publishConfig, undefined);
  assert.equal(pkg.funding, undefined, "package.json funding must remain unset until maintainer provides a URL");
  assert.equal(manifest.funding, undefined, "paseo-plugin.json funding must remain unset until maintainer provides a URL");
  for (const hook of ["prepublish", "prepublishOnly", "publish", "postpublish", "prepare"]) {
    assert.equal(pkg.scripts?.[hook], undefined, `Unexpected publish lifecycle script "${hook}"`);
  }
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    assert.doesNotMatch(String(cmd), /\bnpm\s+publish\b/i, `Script "${name}" must not invoke npm publish`);
  }

  assert.equal(pkg.name, "paseo-engineers");
  assert.equal(manifest.id, "paseo-engineers");
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  assert.ok(manifest.name?.trim() && manifest.description?.trim() && manifest.requirements?.paseo?.trim());
  for (const reqKey of Object.keys(manifest.requirements ?? {})) {
    assert.equal(
      ALLOWED_REQUIREMENT_KEYS.has(reqKey),
      true,
      `Unknown key "${reqKey}" inside paseo-plugin.json requirements`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(pkg, "license")) {
    assert.ok(typeof pkg.license === "string" && pkg.license.trim().length > 0);
  }
  if (typeof pkg.repository === "string") assert.ok(pkg.repository.trim().length > 0);
  else assert.ok(pkg.repository?.type === "git" && pkg.repository?.url?.trim());
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);

  const lockRoot = lock.packages?.[""];
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lockRoot?.name, pkg.name);
  assert.equal(lockRoot?.version, pkg.version);
  assert.deepEqual(normalizeBin(lockRoot?.bin), normalizeBin(pkg.bin));
  assert.deepEqual(lockRoot?.devDependencies ?? {}, pkg.devDependencies ?? {});
  assert.deepEqual(lockRoot?.dependencies ?? {}, pkg.dependencies ?? {});

  const cliRel = norm(pkg.bin?.["paseo-engineers"] ?? "");
  assert.ok(cliRel);
  const cliStat = statSync(path.join(PLUGIN_ROOT, cliRel));
  assert.equal(cliStat.isFile(), true);
  if (process.platform !== "win32") assert.notEqual(cliStat.mode & 0o111, 0);
  assert.equal(readFileSync(path.join(PLUGIN_ROOT, cliRel), "utf8").split(/\r?\n/, 1)[0], "#!/usr/bin/env node");

  for (const rel of [
    "paseo-plugin.json",
    "OVERVIEW.md",
    "OVERVIEW.zh-CN.md",
    "index.client.tsx",
    "index.server.ts",
    "client",
    "server",
    "server/engineer-format.mjs",
    "shared",
    "shared/slash-commands.mjs",
    cliRel,
    "skills",
    "skills/paseo-engineers/SKILL.md",
    "skills/paseo-engineers/references/cli-reference.md",
  ]) {
    assert.equal(existsSync(path.join(PLUGIN_ROOT, rel)), true, `Missing "${rel}"`);
  }

  // Keep .paseo/ untracked in Git (required for this public plugin repo).
  const trackedPaseo = execFileSync("git", ["ls-files", ".paseo"], {
    cwd: PLUGIN_ROOT,
    encoding: "utf8",
  }).trim();
  assert.equal(trackedPaseo, "", `Expected no tracked .paseo/ files in Git, found:\n${trackedPaseo}`);

  // 2. Icon invariant: square PNG >= 128x128, referenced in manifest.
  const iconRel = assertSafeRelativeAssetPath(manifest.icon, "manifest.icon");
  assert.equal(path.extname(iconRel).toLowerCase(), ".png", "manifest.icon must be a PNG");
  const iconAbs = path.join(PLUGIN_ROOT, iconRel);
  assert.equal(statSync(iconAbs).isFile(), true, `Missing icon "${iconRel}"`);
  const iconInfo = inspectImage(iconAbs);
  assert.equal(iconInfo.width, iconInfo.height, `Icon must be square, got ${iconInfo.width}x${iconInfo.height}`);
  assert.ok(iconInfo.width >= 128, `Icon must be >= 128x128 for detail views, got ${iconInfo.width}x${iconInfo.height}`);

  // 3. Translations contract: canonical BCP-47 keys, non-"en", allowed keys only, zh-CN localized metadata and media.
  assert.ok(
    manifest.translations && typeof manifest.translations === "object" && !Array.isArray(manifest.translations),
    "manifest.translations must be an object",
  );
  for (const [tag, loc] of Object.entries(manifest.translations)) {
    assertCanonicalBcp47(tag, "manifest.translations key");
    assert.notEqual(tag, "en", 'Default English metadata belongs at top level, not under translations["en"]');
    assert.ok(loc && typeof loc === "object" && !Array.isArray(loc), `translations["${tag}"] must be an object`);
    for (const field of Object.keys(loc)) {
      assert.equal(
        ALLOWED_TRANSLATION_KEYS.has(field),
        true,
        `Unexpected key "${field}" inside translations["${tag}"]`,
      );
    }
  }
  const zhTranslation = manifest.translations["zh-CN"];
  assert.ok(zhTranslation, 'Expected translations["zh-CN"] in paseo-plugin.json');
  assert.ok(typeof zhTranslation.name === "string" && zhTranslation.name.trim().length > 0);
  assert.match(zhTranslation.name, CJK_RE, 'translations["zh-CN"].name should be localized in Chinese');
  assert.ok(typeof zhTranslation.description === "string" && zhTranslation.description.trim().length > 0);
  assert.match(zhTranslation.description, CJK_RE, 'translations["zh-CN"].description should be localized in Chinese');

  // 4. Media contract for both default (en) and zh-CN: 16:10 hero in slot 0, >= 4 showcase images, valid MP4/WebM demo video.
  const referencedAssets = new Set([iconRel]);

  function validateMediaList(mediaList, label) {
    assert.ok(Array.isArray(mediaList) && mediaList.length > 0, `${label} must be a non-empty array`);
    let imageCount = 0;
    let videoCount = 0;
    const slotMeta = [];

    mediaList.forEach((rawRef, index) => {
      const rel = assertSafeRelativeAssetPath(rawRef, `${label}[${index}]`);
      const ext = path.extname(rel).toLowerCase();
      assert.equal(
        ALLOWED_MEDIA_EXTS.has(ext),
        true,
        `${label}[${index}] ("${rel}") has unsupported extension "${ext}"`,
      );
      const abs = path.join(PLUGIN_ROOT, rel);
      assert.equal(statSync(abs).isFile(), true, `Missing media asset "${rel}"`);
      referencedAssets.add(rel);
      slotMeta.push({ rel, ext, hash: sha256File(abs) });

      if (index === 0) {
        assert.equal(
          IMAGE_EXTS.has(ext),
          true,
          `${label}[0] (hero slot) must be a raster image so directory cards render a thumbnail, got "${rel}"`,
        );
      }

      if (IMAGE_EXTS.has(ext)) {
        imageCount += 1;
        const info = inspectImage(abs);
        assert.ok(
          info.width >= 960 && info.height >= 600,
          `${label}[${index}] image "${rel}" resolution too small (${info.width}x${info.height}, expected >= 960x600)`,
        );
        if (index === 0) {
          const ratio = info.width / info.height;
          assert.ok(
            Math.abs(ratio - 1.6) <= 0.008,
            `${label}[0] hero image "${rel}" must have a 16:10 aspect ratio (1.6), got ${info.width}x${info.height} (${ratio.toFixed(4)})`,
          );
        }
      } else if (VIDEO_EXTS.has(ext)) {
        videoCount += 1;
        const info = inspectVideo(abs);
        assert.ok(
          info.bytes <= 10 * 1024 * 1024,
          `${label}[${index}] video "${rel}" exceeds 10 MB distribution budget (${info.bytes} bytes)`,
        );
        if (info.format === "mp4") {
          assert.ok(
            info.durationSec >= 18 && info.durationSec <= 35,
            `${label}[${index}] video "${rel}" duration should be ~20-30s, got ${info.durationSec.toFixed(2)}s`,
          );
          assert.ok(
            info.width >= 960 && info.height >= 600,
            `${label}[${index}] MP4 "${rel}" dimensions too small (${info.width}x${info.height})`,
          );
          assert.ok(
            info.codecs.some((c) => WEB_VIDEO_CODECS.has(c)),
            `${label}[${index}] video "${rel}" must use a web-compatible codec (${[...WEB_VIDEO_CODECS].join("/")}), got [${info.codecs.join(", ")}]`,
          );
          assert.equal(info.fastStart, true, `${label}[${index}] MP4 "${rel}" should place moov before mdat for web streaming`);
        }
      }
    });

    assert.ok(imageCount >= 5, `${label} must include hero + at least 4 showcase images (found ${imageCount})`);
    assert.ok(videoCount >= 1, `${label} must include at least one MP4/WebM demo video`);
    return slotMeta;
  }

  const enMediaSlots = validateMediaList(manifest.media, "manifest.media");
  const zhMediaSlots = validateMediaList(zhTranslation.media, 'manifest.translations["zh-CN"].media');

  // Verify zh-CN media has slot parity with en, distinct localized paths, and distinct binary contents (not accidental en copies).
  assert.equal(
    zhMediaSlots.length,
    enMediaSlots.length,
    `zh-CN media slot count (${zhMediaSlots.length}) must match default en media count (${enMediaSlots.length})`,
  );
  for (let i = 0; i < enMediaSlots.length; i += 1) {
    assert.equal(
      zhMediaSlots[i].ext,
      enMediaSlots[i].ext,
      `zh-CN media[${i}] format (${zhMediaSlots[i].ext}) should match en media[${i}] (${enMediaSlots[i].ext})`,
    );
    assert.notEqual(
      zhMediaSlots[i].rel,
      enMediaSlots[i].rel,
      `zh-CN media[${i}] must reference a localized asset instead of reusing "${enMediaSlots[i].rel}"`,
    );
    assert.notEqual(
      zhMediaSlots[i].hash,
      enMediaSlots[i].hash,
      `zh-CN media[${i}] ("${zhMediaSlots[i].rel}") is byte-identical to en asset "${enMediaSlots[i].rel}"`,
    );
  }

  for (const [tag, loc] of Object.entries(manifest.translations)) {
    if (tag === "zh-CN" || !Array.isArray(loc?.media)) continue;
    validateMediaList(loc.media, `manifest.translations["${tag}"].media`);
  }

  // 5. Zero unreferenced legacy files left in assets/.
  const assetsOnDisk = collectFilesRecursive(path.join(PLUGIN_ROOT, "assets"), PLUGIN_ROOT).sort();
  const unreferencedAssets = assetsOnDisk.filter((rel) => !referencedAssets.has(rel));
  assert.deepEqual(
    unreferencedAssets,
    [],
    `Unreferenced files in assets/ should be removed or declared in paseo-plugin.json: ${unreferencedAssets.join(", ")}`,
  );

  // 6. OVERVIEW.md and OVERVIEW.<locale>.md naming, Paseo validator rules, and section/translation parity.
  const overviewFiles = readdirSync(PLUGIN_ROOT)
    .filter((name) => /^OVERVIEW(?:\..+)?\.md$/.test(name))
    .sort();
  assert.equal(overviewFiles.includes("OVERVIEW.md"), true, "Missing OVERVIEW.md");
  assert.equal(overviewFiles.includes("OVERVIEW.zh-CN.md"), true, "Missing OVERVIEW.zh-CN.md");
  const overviewContents = new Map();
  for (const name of overviewFiles) {
    const localeMatch = name.match(/^OVERVIEW\.(.+)\.md$/);
    if (localeMatch) {
      assertCanonicalBcp47(localeMatch[1], `${name} locale suffix`);
      assert.notEqual(localeMatch[1], "en", "English overview must be OVERVIEW.md, not OVERVIEW.en.md");
    }
    const content = readFileSync(path.join(PLUGIN_ROOT, name), "utf8");
    validateOverviewDocument(name, content);
    overviewContents.set(name, content);
  }

  const enOverview = overviewContents.get("OVERVIEW.md");
  const zhOverview = overviewContents.get("OVERVIEW.zh-CN.md");
  const enH2Count = (enOverview.match(/^##\s+/gm) ?? []).length;
  const zhH2Count = (zhOverview.match(/^##\s+/gm) ?? []).length;
  assert.equal(
    zhH2Count,
    enH2Count,
    `OVERVIEW.zh-CN.md top-level section count (${zhH2Count}) should match OVERVIEW.md (${enH2Count})`,
  );
  const zhCjkCount = (zhOverview.match(/[\u4e00-\u9fff]/g) ?? []).length;
  assert.ok(
    zhCjkCount >= 200,
    `OVERVIEW.zh-CN.md appears incompletely translated (only ${zhCjkCount} CJK characters)`,
  );

  // 7. README.md local asset and repository links all exist on disk and contain no /tmp/ paths.
  const readme = readFileSync(path.join(PLUGIN_ROOT, "README.md"), "utf8");
  assert.doesNotMatch(readme, /(^|[\s`("'])\/tmp\//i, "README.md must not contain /tmp/ paths");
  const readmeLinks = assertMarkdownLocalLinksExist("README.md", readme);
  assert.ok(readmeLinks.length > 0, "Expected local asset/doc links in README.md");
});

test("npm pack --dry-run --json includes all runtime, listing, and localized media files and excludes dev/local paths", () => {
  const manifest = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "paseo-plugin.json"), "utf8"));
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: PLUGIN_ROOT,
    encoding: "utf8",
  });
  const parsed = JSON.parse(stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed["paseo-engineers"] ?? Object.values(parsed)[0];
  assert.ok(entry && Array.isArray(entry.files), "Expected npm pack --dry-run --json to report packed files");

  const packedPaths = new Set(entry.files.map((f) => norm(f.path)));
  const runtimeFiles = [
    ...collectFilesRecursive(path.join(PLUGIN_ROOT, "client"), PLUGIN_ROOT),
    ...collectFilesRecursive(path.join(PLUGIN_ROOT, "server"), PLUGIN_ROOT),
    ...collectFilesRecursive(path.join(PLUGIN_ROOT, "shared"), PLUGIN_ROOT),
    ...collectFilesRecursive(path.join(PLUGIN_ROOT, "skills"), PLUGIN_ROOT),
  ];
  const requiredPacked = [
    "package.json",
    "paseo-plugin.json",
    "OVERVIEW.md",
    "OVERVIEW.zh-CN.md",
    "README.md",
    "index.client.tsx",
    "index.server.ts",
    "server/engineer-format.mjs",
    "shared/slash-commands.mjs",
    "scripts/paseo-engineers.mjs",
    "skills/paseo-engineers/SKILL.md",
    "skills/paseo-engineers/references/cli-reference.md",
    norm(manifest.icon),
    ...manifest.media.map(norm),
    ...manifest.translations["zh-CN"].media.map(norm),
    ...runtimeFiles,
  ];
  for (const rel of requiredPacked) {
    assert.equal(packedPaths.has(rel), true, `npm pack tarball is missing required file "${rel}"`);
  }

  for (const packed of packedPaths) {
    for (const forbiddenPrefix of ["tests/", ".paseo/", "internal-docs/", "bin/", ".githooks/"]) {
      assert.equal(
        packed.startsWith(forbiddenPrefix),
        false,
        `npm pack tarball must not include "${packed}"`,
      );
    }
  }

  assert.ok(
    typeof entry.size === "number" && entry.size > 0 && entry.size < 25 * 1024 * 1024,
    `Unexpected npm pack tarball size: ${entry.size} bytes`,
  );
});

test("CLI and server env path parity across PASEO_HOME, PASEO_ENGINEERS_DIR, and PASEO_ENGINEERS_DATA_DIR", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-eng-env-")));
  const prevEnv = snapshotEnv();
  const prevCwd = process.cwd();
  const defaultHome = path.join(os.homedir(), ".paseo");

  try {
    process.chdir(root);
    const cases = [
      [{}, path.join(defaultHome, "paseo-engineers", "engineers"), path.join(defaultHome, "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "   ", PASEO_ENGINEERS_DIR: "   ", PASEO_ENGINEERS_DATA_DIR: "   " }, path.join(defaultHome, "paseo-engineers", "engineers"), path.join(defaultHome, "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "  ./rel-paseo  " }, path.join(path.resolve("./rel-paseo"), "paseo-engineers", "engineers"), path.join(path.resolve("./rel-paseo"), "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "../rel-paseo" }, path.join(path.resolve("../rel-paseo"), "paseo-engineers", "engineers"), path.join(path.resolve("../rel-paseo"), "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "./base-home", PASEO_ENGINEERS_DIR: "  ./rel-eng  " }, path.resolve("./rel-eng"), path.join(path.resolve("./base-home"), "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "./base-home", PASEO_ENGINEERS_DATA_DIR: "  ./rel-data  " }, path.join(path.resolve("./base-home"), "paseo-engineers", "engineers"), path.resolve("./rel-data")],
    ];
    for (const [patch, expEng, expData] of cases) {
      setEnv(patch);
      const storageDir = getStorageEngineersDir();
      assert.equal(path.isAbsolute(storageDir), true);
      assert.equal(storageDir, expEng);
      assert.equal(getCliEngineersDir(process.env), expEng);
      assert.equal(getGlobalKnowledgeRoot(), path.dirname(expEng));
      assert.equal(getPluginDataDir(), expData);
    }

    let stdout = "";
    let stderr = "";
    const code = runCli(["list", "--json"], {
      env: { PASEO_HOME: "  ./empty-home  ", PASEO_ENGINEERS_DIR: "   " },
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

test("clean host startup on a fresh non-existent PASEO_HOME seeds skill-creator, serves defaults, handles hooks safely, and tears down cleanly", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-eng-clean-")));
  const freshHome = path.join(root, "uninitialized", "paseo-home");
  const prevEnv = snapshotEnv();
  let cleanup = null;

  try {
    assert.equal(existsSync(freshHome), false);
    setEnv({ PASEO_HOME: freshHome });

    const mock = createMockPaseo({ projects: [], workspaces: [], agents: [], agentProfiles: [], providerSnapshot: [] });
    const server = createMockPluginServer();
    cleanup = contribute(server);
    await Promise.all([ensureBuiltinSkillsSeeded(), ensureJournalRecovered(), ensureDreamRecovered()]);

    const skillPath = path.join(freshHome, "paseo-engineers", "skills", "_shared", BUILTIN_SKILL_CREATOR_ID, "SKILL.md");
    assert.equal(existsSync(skillPath), true);
    assert.deepEqual(
      listEngineersRpc.output.parse(await server.invokeRpc(listEngineersRpc, {}, { paseo: mock.paseo })),
      { engineers: [], storageDir: path.join(freshHome, "paseo-engineers", "engineers") },
    );
    assert.deepEqual(
      listProjectSummariesRpc.output.parse(await server.invokeRpc(listProjectSummariesRpc, {}, { paseo: mock.paseo })),
      { summaries: [] },
    );
    assert.deepEqual(
      dreamSettingsGetRpc.output.parse(await server.invokeRpc(dreamSettingsGetRpc, {}, { paseo: mock.paseo })),
      { config: { mode: "inherit" }, revision: null },
    );
    const shared = knowledgeListRpc.output.parse(
      await server.invokeRpc(knowledgeListRpc, { target: { scope: "shared" } }, { paseo: mock.paseo }),
    );
    assert.equal(shared.items.length, 1);
    assert.equal(shared.items[0].file.id, BUILTIN_SKILL_CREATOR_ID);
    assert.equal(shared.items[0].enabled, true);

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
    assert.equal(mock.calls.agentsCreate.length, 0);
    assert.equal(mock.calls.agentsSend.length, 0);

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
  const env = await createTempEnv("paseo-eng-watch-err-");
  const noop = { write: () => {} };
  const extPath = path.join(env.engineersDir, "ext-eng.md");
  let stop = null;

  try {
    const startCapture = await captureConsoleErrors(() => {
      stop = startWatchingEngineersDir({
        watch: () => { throw Object.assign(new Error("simulated EMFILE"), { code: "EMFILE" }); },
      });
    });
    assert.match(startCapture.errors.flat().join(" "), /Could not watch engineers directory/);
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), true);
    assert.deepEqual(await listEngineers(), []);
    assert.equal(await getEngineer("ext-eng"), null);

    assert.equal(runCli(["create", "--name", "Ext Eng", "--goal", "v1", "--json"], { engineersDir: env.engineersDir, stdout: noop, stderr: noop }), 0);
    assert.deepEqual((await listEngineers()).map((e) => [e.slug, e.goal]), [["ext-eng", "v1"]]);
    assert.equal((await getEngineer("ext-eng"))?.goal, "v1");

    await writeFile(extPath, serializeEngineerMarkdown(makeEngineer({ slug: "ext-eng", name: "Ext Eng", goal: "v2" })), "utf8");
    assert.equal((await listEngineers())[0]?.goal, "v2");
    assert.equal((await getEngineer("ext-eng"))?.goal, "v2");
    stop();
    stop = null;
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), false);

    let closed = false;
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close() { closed = true; throw new Error("close failure"); },
    });
    stop = startWatchingEngineersDir({ watch: () => fakeWatcher });
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), false);
    assert.equal((await listEngineers())[0]?.goal, "v2");
    assert.equal((await getEngineer("ext-eng"))?.goal, "v2");

    const errCapture = await captureConsoleErrors(() => {
      fakeWatcher.emit("error", new Error("runtime watch failure"));
    });
    assert.match(errCapture.errors.flat().join(" "), /Engineers directory watcher error/);
    assert.equal(closed, true);
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), true);

    await writeFile(extPath, serializeEngineerMarkdown(makeEngineer({ slug: "ext-eng", name: "Ext Eng", goal: "v3" })), "utf8");
    assert.equal((await listEngineers())[0]?.goal, "v3");
    assert.equal((await getEngineer("ext-eng"))?.goal, "v3");
    await unlink(extPath);
    assert.deepEqual(await listEngineers(), []);
    assert.equal(await getEngineer("ext-eng"), null);
    assert.doesNotThrow(() => stop());
    stop = null;
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), false);
  } finally {
    if (stop) stop();
    await env.cleanup();
  }
});

test("packaged plugin copy executes CLI standalone via symlinked bin and shebang without node_modules", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-eng-pkg-cli-")));
  const installedDir = path.join(root, "plugins", "paseo-engineers");
  const binDir = path.join(root, "bin");
  const symlinkBin = path.join(binDir, "paseo-engineers");
  const paseoHome = path.join(root, "paseo-home");
  const repoDir = path.join(root, "sample-repo");

  try {
    const pkg = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    await mkdir(installedDir, { recursive: true });
    await cp(path.join(PLUGIN_ROOT, "package.json"), path.join(installedDir, "package.json"));
    for (const rawEntry of pkg.files ?? []) {
      if (typeof rawEntry !== "string" || rawEntry.startsWith("!") || rawEntry.includes("*")) {
        continue;
      }
      const rel = norm(rawEntry);
      const src = path.join(PLUGIN_ROOT, rel);
      if (!existsSync(src)) continue;
      const dst = path.join(installedDir, rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: true });
    }

    assert.equal(existsSync(path.join(installedDir, "node_modules")), false);
    const installedCli = path.join(installedDir, norm(pkg.bin["paseo-engineers"]));
    assert.equal(existsSync(installedCli), true);
    assert.equal(existsSync(path.join(installedDir, "skills/paseo-engineers/SKILL.md")), true);
    assert.equal(
      existsSync(path.join(installedDir, "skills/paseo-engineers/references/cli-reference.md")),
      true,
    );

    await mkdir(binDir, { recursive: true });
    await symlink(installedCli, symlinkBin);
    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    const subEnv = {
      ...process.env,
      PASEO_HOME: paseoHome,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    delete subEnv.PASEO_ENGINEERS_DIR;

    // Invoke via symlinked bin through Node (exercises isDirectExecution symlink resolution)
    const helpRes = await execFileAsync(process.execPath, [symlinkBin, "--help"], {
      cwd: repoDir,
      env: subEnv,
    });
    assert.equal(helpRes.stderr, "");
    assert.match(helpRes.stdout, /^Usage:\s+paseo-engineers <command>/m);

    // Invoke directly via shebang on symlinked bin on POSIX
    const runner = process.platform === "win32" ? process.execPath : symlinkBin;
    const prefix = process.platform === "win32" ? [symlinkBin] : [];

    const createRes = await execFileAsync(
      runner,
      [...prefix, "create", "--name", "Installed Agent", "--provider", "codex", "--json"],
      { cwd: repoDir, env: subEnv },
    );
    assert.equal(createRes.stderr, "");
    assert.equal(JSON.parse(createRes.stdout).slug, "installed-agent");

    const assignRes = await execFileAsync(
      runner,
      [...prefix, "project", "assign", "installed-agent", "--default", "--json"],
      { cwd: repoDir, env: subEnv },
    );
    assert.equal(assignRes.stderr, "");
    assert.equal(JSON.parse(assignRes.stdout).default, true);

    const listRes = await execFileAsync(
      runner,
      [...prefix, "project", "list", "--json"],
      { cwd: repoDir, env: subEnv },
    );
    assert.equal(listRes.stderr, "");
    const listed = JSON.parse(listRes.stdout);
    assert.equal(listed.projectPath, repoDir);
    assert.equal(listed.engineers.length, 1);
    assert.equal(listed.engineers[0].slug, "installed-agent");
    assert.equal(listed.engineers[0].exists, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
