import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import {
  createTeamSyncHub,
  resolveEngineerModelSummary,
  TEAM_DATA_ROOT,
  TEAM_DREAM_SETTINGS_ROOT,
  TEAM_DRIFT_ROOT,
  TEAM_JOURNAL_ROOT,
  TEAM_KNOWLEDGE_ROOT,
  TEAM_QUERY_KEYS,
  TEAM_ROLE_PREVIEW_ROOT,
} from "../client/host-data.ts";
import { defaultEnglishT } from "../client/i18n.ts";
import {
  canonicalProjectPath,
  formatBytes,
  formatKnowledgeFileLabel,
  getErrorMessage,
  isConflictError,
  KNOWLEDGE_QUERY_KEYS,
  knowledgeFileKey,
  knowledgeFilesEqual,
  knowledgeTargetKeyParts,
  knowledgeTargetSignature,
  normalizeKnowledgeTarget,
} from "../client/knowledge-data.ts";
import {
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
} from "../shared/types.ts";
import { makeEngineer } from "./helpers/mock-paseo.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

function parseTsx(relPath) {
  const fullPath = path.join(PLUGIN_ROOT, relPath);
  const source = readFileSync(fullPath, "utf8");
  const sf = ts.createSourceFile(
    fullPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  return { source, sf };
}

function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

function getLine(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function getJsxTagName(el) {
  return el.tagName.getText(el.getSourceFile());
}

function getJsxAttr(el, attrName) {
  for (const prop of el.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.text === attrName) {
      return prop;
    }
  }
  return undefined;
}

function getNumericLiteral(expr) {
  const unwrapped = ts.isJsxExpression(expr) ? expr.expression : expr;
  if (!unwrapped) return null;
  if (ts.isNumericLiteral(unwrapped)) {
    return Number(unwrapped.text);
  }
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(unwrapped.operand)
  ) {
    return -Number(unwrapped.operand.text);
  }
  return null;
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function objectHasProp(objLiteral, propName) {
  return objLiteral.properties.some(
    (prop) =>
      (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
      getPropertyNameText(prop.name) === propName,
  );
}

function getObjectProp(objLiteral, propName) {
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === propName) {
      return prop.initializer;
    }
  }
  return undefined;
}

function findFunctionDeclaration(root, name) {
  let found = null;
  visit(root, (node) => {
    if (!found && ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
    }
  });
  return found;
}

function collectClientSourceFiles(dirRel) {
  const out = [];
  const absDir = path.join(PLUGIN_ROOT, dirRel);
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectClientSourceFiles(childRel));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(childRel);
    }
  }
  return out;
}

test("every <ProviderIcon> across client/ and index.client.tsx passes an explicit color prop", () => {
  const files = [...collectClientSourceFiles("client"), "index.client.tsx"].sort();
  let totalUsages = 0;
  const usageFiles = [];

  for (const relPath of files) {
    const { sf } = parseTsx(relPath);
    visit(sf, (node) => {
      if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) {
        return;
      }
      if (getJsxTagName(node) !== "ProviderIcon") return;

      totalUsages += 1;
      usageFiles.push(relPath);
      const loc = `${relPath}:${getLine(sf, node.getStart(sf))}`;
      const colorAttr = getJsxAttr(node, "color");
      assert.ok(colorAttr, `<ProviderIcon> at ${loc} must pass an explicit color prop`);
      assert.ok(colorAttr.initializer, `<ProviderIcon> color prop at ${loc} must have a value`);

      if (ts.isStringLiteral(colorAttr.initializer)) {
        assert.notEqual(
          colorAttr.initializer.text.trim(),
          "",
          `<ProviderIcon> color prop at ${loc} must not be empty`,
        );
      } else if (ts.isJsxExpression(colorAttr.initializer)) {
        const expr = colorAttr.initializer.expression;
        assert.ok(expr, `<ProviderIcon> color expression at ${loc} must not be empty`);
        assert.equal(
          expr.kind === ts.SyntaxKind.NullKeyword ||
            (ts.isIdentifier(expr) && expr.text === "undefined") ||
            (ts.isStringLiteral(expr) && expr.text.trim() === ""),
          false,
          `<ProviderIcon> color prop at ${loc} must not be empty/null/undefined`,
        );
      }
    });
  }

  assert.equal(
    totalUsages,
    2,
    `Expected 2 <ProviderIcon> usages (team-screen.tsx, team-workspace-panel.tsx), found ${totalUsages} (${usageFiles.join(", ")})`,
  );
  assert.deepEqual(usageFiles, [
    "client/team-screen.tsx",
    "client/team-workspace-panel.tsx",
  ]);
});

test("engineer-editor.tsx preserves 2.5x Job Description sizing, Success Criteria field ordering, TeamDialog wrapper, and removed hint guards", () => {
  const { sf } = parseTsx("client/engineer-editor.tsx");

  const textInputsByField = new Map();
  let configSourceSelect = null;
  const dialogTags = [];
  const modalTags = [];

  visit(sf, (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = getJsxTagName(node);
      if (tag === "TextInput") {
        const valueAttr = getJsxAttr(node, "value");
        const valueText =
          valueAttr?.initializer && ts.isJsxExpression(valueAttr.initializer)
            ? valueAttr.initializer.expression?.getText(sf)
            : null;
        if (valueText) {
          textInputsByField.set(valueText, node);
        }
      } else if (tag === "SettingsSelect") {
        const labelAttr = getJsxAttr(node, "label");
        const labelText = labelAttr?.initializer?.getText(sf) ?? "";
        if (
          labelText.includes("engineerEditor.configSource") ||
          (labelAttr?.initializer &&
            ts.isStringLiteral(labelAttr.initializer) &&
            labelAttr.initializer.text === "Configuration source")
        ) {
          configSourceSelect = node;
        }
      } else if (tag === "TeamDialog") {
        dialogTags.push(node);
      } else if (tag === "Modal") {
        modalTags.push(node);
      }
    }
  });

  // Job Description sizing: multiline, numberOfLines={10}, styles.jobDescriptionInput (minHeight: 240).
  const jobInput = textInputsByField.get("draft.jobDescription");
  const scInput = textInputsByField.get("draft.successCriteria");
  const callInput = textInputsByField.get("draft.whenToCall");
  assert.ok(jobInput, "Expected <TextInput value={draft.jobDescription} />");
  assert.ok(scInput, "Expected <TextInput value={draft.successCriteria} />");
  assert.ok(callInput, "Expected <TextInput value={draft.whenToCall} />");

  assert.ok(getJsxAttr(jobInput, "multiline"), "Job Description input must be multiline");
  const linesAttr = getJsxAttr(jobInput, "numberOfLines");
  assert.equal(
    linesAttr?.initializer ? getNumericLiteral(linesAttr.initializer) : null,
    10,
    "Job Description input must have numberOfLines={10}",
  );
  const jobStyleAttr = getJsxAttr(jobInput, "style");
  assert.match(jobStyleAttr?.getText(sf) ?? "", /styles\.jobDescriptionInput/);

  let jobMinHeight = null;
  visit(sf, (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(sf) === "StyleSheet.create" &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const jobStyleObj = getObjectProp(node.arguments[0], "jobDescriptionInput");
      if (jobStyleObj && ts.isObjectLiteralExpression(jobStyleObj)) {
        const minHeightExpr = getObjectProp(jobStyleObj, "minHeight");
        if (minHeightExpr) {
          jobMinHeight = getNumericLiteral(minHeightExpr);
        }
      }
    }
  });
  assert.equal(jobMinHeight, 240, "styles.jobDescriptionInput.minHeight must be 240");

  // Success Criteria field is multiline, updates draft.successCriteria, and sits between Job Description and When to Call.
  assert.ok(getJsxAttr(scInput, "multiline"), "Success Criteria input must be multiline");
  assert.match(getJsxAttr(scInput, "onChangeText")?.getText(sf) ?? "", /successCriteria/);
  assert.ok(
    jobInput.getStart(sf) < scInput.getStart(sf) && scInput.getStart(sf) < callInput.getStart(sf),
    "Success Criteria field must appear after Job Description and before When to Call",
  );

  // Empty draft initialization and trimmed save payload.
  const createEmptyFn = findFunctionDeclaration(sf, "createEmptyEngineer");
  assert.ok(createEmptyFn, "Expected createEmptyEngineer()");
  let initializesEmptySuccessCriteria = false;
  visit(createEmptyFn, (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      getPropertyNameText(node.name) === "successCriteria" &&
      ts.isStringLiteral(node.initializer) &&
      node.initializer.text === ""
    ) {
      initializesEmptySuccessCriteria = true;
    }
  });
  assert.equal(initializesEmptySuccessCriteria, true);

  const editorFn = findFunctionDeclaration(sf, "EngineerEditorModal");
  assert.ok(editorFn, "Expected EngineerEditorModal()");
  const handleSaveFn = findFunctionDeclaration(editorFn, "handleSave");
  assert.ok(handleSaveFn, "Expected handleSave() inside EngineerEditorModal");
  let savesTrimmedSuccessCriteria = false;
  visit(handleSaveFn, (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      getPropertyNameText(node.name) === "successCriteria" &&
      /draft\.successCriteria\.trim\(\)/.test(node.initializer.getText(sf))
    ) {
      savesTrimmedSuccessCriteria = true;
    }
  });
  assert.equal(savesTrimmedSuccessCriteria, true);

  // Removed Model & Provider hint strings must not reappear.
  const removedHints = [
    "Use a saved Paseo Agent Profile or configure provider, model, mode, and thinking manually.",
    "Applies the profile's provider, model, mode, thinking level, and options.",
  ];
  visit(sf, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      for (const removed of removedHints) {
        assert.equal(
          node.text.includes(removed),
          false,
          `Removed hint string found at line ${getLine(sf, node.getStart(sf))}: "${removed}"`,
        );
      }
    }
  });

  assert.ok(configSourceSelect, 'Expected <SettingsSelect label="Configuration source" />');
  assert.equal(
    getJsxAttr(configSourceSelect, "hint"),
    undefined,
    'Configuration source SettingsSelect must not pass a hint prop',
  );

  // Uses TeamDialog instead of Modal and routes dismissal/confirmation cleanly.
  assert.equal(dialogTags.length, 1, "EngineerEditorModal must render <TeamDialog>");
  assert.equal(modalTags.length, 0, "EngineerEditorModal must not render <Modal>");
  const editorDialogEl = dialogTags[0];
  assert.equal(
    getJsxAttr(editorDialogEl, "onRequestClose")?.initializer?.expression?.getText(sf) ?? null,
    "handleRequestClose",
    "EngineerEditorModal <TeamDialog> must pass onRequestClose={handleRequestClose}",
  );
  assert.equal(
    getJsxAttr(editorDialogEl, "suspended")?.initializer?.expression?.getText(sf) ?? null,
    "knowledgeOpen",
    "EngineerEditorModal <TeamDialog> must pass suspended={knowledgeOpen}",
  );
  assert.ok(
    getJsxAttr(editorDialogEl, "confirmation"),
    "EngineerEditorModal <TeamDialog> must pass confirmation",
  );
  let footerCancelBtn = null;
  visit(editorFn, (node) => {
    if (footerCancelBtn || !ts.isJsxElement(node)) return;
    if (getJsxTagName(node.openingElement) !== "Pressable") return;
    const text = node.getText(sf);
    if (text.includes("common.cancel") || text.includes("Cancel")) {
      footerCancelBtn = node.openingElement;
    }
  });
  assert.ok(footerCancelBtn, "EngineerEditorModal must render a footer Cancel <Pressable>");
  assert.equal(
    getJsxAttr(footerCancelBtn, "onPress")?.initializer?.expression?.getText(sf) ?? null,
    "handleRequestClose",
    "EngineerEditorModal footer Cancel must call handleRequestClose",
  );
});

test("project-assignments.tsx omits removed default-switch copy, renders icon-only Star toggle, and stages edits for explicit Save", () => {
  const { sf } = parseTsx("client/project-assignments.tsx");

  // Visible <Text> elements must not reintroduce removed default-switch copy.
  const bannedVisibleStrings = [
    "Default for new workspaces",
    "Pre-select",
    "automatically in the New",
  ];
  visit(sf, (node) => {
    if (!ts.isJsxElement(node)) return;
    if (getJsxTagName(node.openingElement) !== "Text") return;
    for (const child of node.children) {
      const text = ts.isJsxText(child)
        ? child.text
        : ts.isJsxExpression(child) &&
            child.expression &&
            (ts.isStringLiteral(child.expression) ||
              ts.isNoSubstitutionTemplateLiteral(child.expression))
          ? child.expression.text
          : null;
      if (text === null) continue;
      for (const banned of bannedVisibleStrings) {
        assert.equal(
          text.includes(banned),
          false,
          `Removed default copy "${banned}" found in <Text> at line ${getLine(sf, child.getStart(sf))}`,
        );
      }
    }
  });

  const dialogFn = findFunctionDeclaration(sf, "ProjectAssignmentEditor");
  assert.ok(dialogFn, "Expected ProjectAssignmentEditor()");

  // Star toggle button is icon-only with accessibilityLabel and accessibilityState.
  let starButton = null;
  visit(dialogFn, (node) => {
    if (starButton || !ts.isJsxElement(node)) return;
    if (getJsxTagName(node.openingElement) !== "Pressable") return;
    const onPressAttr = getJsxAttr(node.openingElement, "onPress");
    if (!onPressAttr || !/handleToggleDefault/.test(onPressAttr.getText(sf))) return;
    let hasStarIcon = false;
    let hasTextChild = false;
    visit(node, (inner) => {
      if (ts.isJsxOpeningElement(inner) || ts.isJsxSelfClosingElement(inner)) {
        const tag = getJsxTagName(inner);
        if (tag === "Icon") {
          const nameAttr = getJsxAttr(inner, "name");
          if (nameAttr?.initializer && ts.isStringLiteral(nameAttr.initializer) && nameAttr.initializer.text === "Star") {
            hasStarIcon = true;
          }
        }
        if (tag === "Text") {
          hasTextChild = true;
        }
      }
    });
    if (hasStarIcon) {
      starButton = { node, hasTextChild };
    }
  });
  assert.ok(starButton, "Expected Star toggle <Pressable> calling handleToggleDefault");
  assert.equal(starButton.hasTextChild, false, "Star toggle button must be icon-only (no <Text>)");
  assert.ok(
    getJsxAttr(starButton.node.openingElement, "accessibilityLabel"),
    "Star toggle button must have accessibilityLabel",
  );
  assert.ok(
    getJsxAttr(starButton.node.openingElement, "accessibilityState"),
    "Star toggle button must have accessibilityState",
  );

  // Staged edits: mutators update local draft only; saveProjectTeam.mutateAsync runs solely in handleSave.
  const handleToggleEngineer = findFunctionDeclaration(dialogFn, "handleToggleEngineer");
  const handleToggleDefault = findFunctionDeclaration(dialogFn, "handleToggleDefault");
  const handleInstructionsChange = findFunctionDeclaration(dialogFn, "handleInstructionsChange");
  const handleSave = findFunctionDeclaration(dialogFn, "handleSave");
  const handleRequestClose = findFunctionDeclaration(dialogFn, "handleRequestClose");

  assert.ok(handleToggleEngineer && handleToggleDefault && handleInstructionsChange);
  assert.ok(handleSave && handleRequestClose);

  for (const [name, fn] of [
    ["handleToggleEngineer", handleToggleEngineer],
    ["handleToggleDefault", handleToggleDefault],
    ["handleInstructionsChange", handleInstructionsChange],
  ]) {
    let callsSetDraft = false;
    let callsSave = false;
    visit(fn, (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        if (callee === "setDraftConfig") callsSetDraft = true;
        if (callee === "saveProjectTeam.mutate" || callee === "saveProjectTeam.mutateAsync") {
          callsSave = true;
        }
      }
    });
    assert.equal(callsSetDraft, true, `${name} must stage edits via setDraftConfig`);
    assert.equal(callsSave, false, `${name} must not save immediately`);
  }

  let mutateAsyncInSave = 0;
  visit(dialogFn, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression.getText(sf);
    assert.notEqual(
      callee,
      "saveProjectTeam.mutate",
      "ProjectAssignmentEditor must use explicit saveProjectTeam.mutateAsync inside handleSave only",
    );
    if (callee === "saveProjectTeam.mutateAsync") {
      const start = node.getStart(sf);
      const insideHandleSave =
        start >= handleSave.getStart(sf) && node.getEnd() <= handleSave.getEnd();
      assert.equal(
        insideHandleSave,
        true,
        `saveProjectTeam.mutateAsync called outside handleSave at line ${getLine(sf, start)}`,
      );
      mutateAsyncInSave += 1;
    }
  });
  assert.equal(mutateAsyncInSave, 1, "Expected exactly one saveProjectTeam.mutateAsync call in handleSave");

  // Unsaved-changes guard on close.
  const closeBodyText = handleRequestClose.getText(sf);
  assert.match(closeBodyText, /\bisDirty\b/);
  assert.match(closeBodyText, /\bsetConfirmingDiscard\(true\)/);

  // Background refetch errors must not disable editing or drop unsaved edits.
  const varInits = new Map();
  visit(dialogFn, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      varInits.set(node.name.text, node.initializer.getText(sf));
    }
  });
  const blockingExpr = varInits.get("hasBlockingFetchError") ?? "";
  const editingDisabledExpr = varInits.get("editingDisabled") ?? "";
  const isDirtyExpr = varInits.get("isDirty") ?? "";
  assert.match(blockingExpr, /Boolean\(fetchError\)\s*&&\s*!projectTeamQuery\.data/);
  assert.match(editingDisabledExpr, /\bhasBlockingFetchError\b/);
  assert.equal(editingDisabledExpr.includes("Boolean(fetchError)"), false);
  assert.match(isDirtyExpr, /!hasBlockingFetchError\b/);
  assert.equal(isDirtyExpr.includes("!fetchError"), false);
  assert.match(
    isDirtyExpr,
    /hasParseError\s*\?\s*!configsEqual\(draftConfig,\s*syncedConfig\)\s*:\s*!configsEqual\(draftConfig,\s*savedConfig\)/,
    "isDirty must compare draftConfig against syncedConfig when parseError develops after local edits",
  );

  // Inline editor (no TeamDialog): renders DiscardConfirmation inline and Back/Cancel call handleRequestClose.
  let teamDialogEl = null;
  let discardConfirmationEl = null;
  let backButtonEl = null;
  let cancelButtonEl = null;
  visit(dialogFn, (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = getJsxTagName(node);
      if (tag === "TeamDialog") teamDialogEl = node;
      else if (tag === "DiscardConfirmation") discardConfirmationEl = node;
      else if (tag === "Pressable") {
        const a11y = getJsxAttr(node, "accessibilityLabel");
        const a11yText = a11y?.initializer?.getText(sf) ?? "";
        if (
          a11yText.includes("project.backToProjects") ||
          (a11y?.initializer &&
            ts.isStringLiteral(a11y.initializer) &&
            a11y.initializer.text === "Back to projects")
        ) {
          backButtonEl = node;
        }
      }
    }
    if (
      ts.isJsxElement(node) &&
      getJsxTagName(node.openingElement) === "Pressable" &&
      (node.getText(sf).includes("common.cancel") || node.getText(sf).includes("Cancel"))
    ) {
      cancelButtonEl = node.openingElement;
    }
  });
  assert.equal(teamDialogEl, null, "ProjectAssignmentEditor must render inline without <TeamDialog>");
  assert.ok(discardConfirmationEl, "ProjectAssignmentEditor must render inline <DiscardConfirmation>");
  assert.equal(
    getJsxAttr(backButtonEl, "onPress")?.initializer?.expression?.getText(sf) ?? null,
    "handleRequestClose",
    "Back to projects button must call handleRequestClose",
  );
  assert.equal(
    getJsxAttr(cancelButtonEl, "onPress")?.initializer?.expression?.getText(sf) ?? null,
    "handleRequestClose",
    "Cancel button must call handleRequestClose",
  );
});

test("all project deep-link launchers pass requestId alongside projectPath and TeamScreen reacts to params.requestId", () => {
  const launcherExpectations = [
    ["client/team-workspace-panel.tsx", 1],
    ["client/workspace-header-team.tsx", 1],
    ["client/team-composer-pill.tsx", 1],
  ];

  // Verify TeamWorkspacePanel routes deep-links through openProjectSettings().
  const { sf: panelSf } = parseTsx("client/team-workspace-panel.tsx");
  const openProjectSettingsFn = findFunctionDeclaration(panelSf, "openProjectSettings");
  assert.ok(openProjectSettingsFn, "Expected openProjectSettings() in client/team-workspace-panel.tsx");
  assert.match(openProjectSettingsFn.getText(panelSf), /\bopenScreen\(/);

  for (const [relPath, expectedCount] of launcherExpectations) {
    const { sf } = parseTsx(relPath);
    let foundCalls = 0;

    visit(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression.getText(sf);
      if (callee !== "openScreen" && !callee.endsWith(".openScreen")) return;
      const arg = node.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) return;
      const screenIdExpr = getObjectProp(arg, "screenId");
      if (!screenIdExpr || !ts.isStringLiteral(screenIdExpr) || screenIdExpr.text !== "engineering-team") {
        return;
      }

      foundCalls += 1;
      const paramsExpr = getObjectProp(arg, "params");
      assert.ok(paramsExpr, `${relPath}:${getLine(sf, node.getStart(sf))} must pass params`);

      let projectPathObjects = 0;
      visit(paramsExpr, (inner) => {
        if (ts.isObjectLiteralExpression(inner) && objectHasProp(inner, "projectPath")) {
          projectPathObjects += 1;
          assert.equal(
            objectHasProp(inner, "requestId"),
            true,
            `${relPath}:${getLine(sf, inner.getStart(sf))} must pass requestId alongside projectPath`,
          );
        }
      });
      assert.ok(
        projectPathObjects >= 1,
        `${relPath}:${getLine(sf, node.getStart(sf))} expected a params branch with projectPath`,
      );
    });

    assert.equal(
      foundCalls,
      expectedCount,
      `Expected ${expectedCount} engineering-team openScreen call(s) in ${relPath}, found ${foundCalls}`,
    );
  }

  // TeamScreen effect watching deep-link params must include params.requestId in dependencies.
  const { sf: screenSf } = parseTsx("client/team-screen.tsx");
  let foundEffect = false;
  visit(screenSf, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "useEffect" &&
      node.arguments.length === 2 &&
      ts.isArrayLiteralExpression(node.arguments[1])
    ) {
      const bodyText = node.arguments[0].getText(screenSf);
      if (bodyText.includes("params.projectPath") && bodyText.includes("setSelectedProjectPath")) {
        foundEffect = true;
        assert.match(bodyText, /\bsetEditorOpen\(false\)/);
        assert.match(bodyText, /\bsetMenuEngineerSlug\(null\)/);
        assert.match(bodyText, /\bsetDeleteCandidateSlug\(null\)/);
        const deps = node.arguments[1].elements.map((el) => el.getText(screenSf));
        assert.ok(
          deps.includes("params.requestId"),
          `TeamScreen deep-link useEffect must depend on params.requestId, got [${deps.join(", ")}]`,
        );
      }
    }
  });
  assert.equal(foundEffect, true, "Expected TeamScreen deep-link useEffect");

  // Background scrollWrapper must be hidden from assistive tech when a wide overlay is open.
  let foundScrollWrapper = false;
  visit(screenSf, (node) => {
    if (
      !foundScrollWrapper &&
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      getJsxTagName(node) === "View"
    ) {
      const styleAttr = getJsxAttr(node, "style");
      if (styleAttr && /styles\.scrollWrapper/.test(styleAttr.getText(screenSf))) {
        foundScrollWrapper = true;
        const ariaHiddenAttr = getJsxAttr(node, "aria-hidden");
        const a11yHiddenAttr = getJsxAttr(node, "accessibilityElementsHidden");
        assert.equal(
          ariaHiddenAttr?.initializer && ts.isJsxExpression(ariaHiddenAttr.initializer)
            ? ariaHiddenAttr.initializer.expression?.getText(screenSf)
            : null,
          "hasWideOverlayOpen",
          "scrollWrapper must pass aria-hidden={hasWideOverlayOpen}",
        );
        assert.equal(
          a11yHiddenAttr?.initializer && ts.isJsxExpression(a11yHiddenAttr.initializer)
            ? a11yHiddenAttr.initializer.expression?.getText(screenSf)
            : null,
          "hasWideOverlayOpen",
          "scrollWrapper must pass accessibilityElementsHidden={hasWideOverlayOpen}",
        );
      }
    }
  });
  assert.equal(foundScrollWrapper, true, "Expected <View style={styles.scrollWrapper}> in TeamScreen");
});

test("shouldUseWideTeamDialog returns true only for non-compact web hosts (real transpiled module)", () => {
  const { source, sf } = parseTsx("client/team-dialog.tsx");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const stubs = {
    react: {
      createElement: () => null,
      useEffect: () => {},
      useRef: (init) => ({ current: init }),
    },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Pressable: "Pressable",
      StyleSheet: {
        create: (obj) => obj,
        absoluteFillObject: {},
      },
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      Modal: Object.assign(() => null, { Content: "Modal.Content" }),
      ScrollView: "ScrollView",
    },
    "./i18n": {
      defaultEnglishT,
      useTeamTranslation: () => ({ locale: "en", t: defaultEnglishT }),
    },
  };

  const mod = { exports: {} };
  const loader = new Function("require", "exports", "module", outputText);
  loader(
    (spec) => {
      if (spec in stubs) return stubs[spec];
      throw new Error(`Unexpected import in client/team-dialog.tsx: ${spec}`);
    },
    mod.exports,
    mod,
  );

  const { shouldUseWideTeamDialog } = mod.exports;
  assert.equal(typeof shouldUseWideTeamDialog, "function");

  assert.equal(shouldUseWideTeamDialog(false, "web"), true);
  assert.equal(shouldUseWideTeamDialog(true, "web"), false);
  assert.equal(shouldUseWideTeamDialog(false, "ios"), false);
  assert.equal(shouldUseWideTeamDialog(false, "android"), false);
  assert.equal(shouldUseWideTeamDialog(true, "ios"), false);
  assert.equal(shouldUseWideTeamDialog(true, "android"), false);

  // Structural checks on TeamDialog: default maxWidth = 1040, open && !suspended guard, Escape -> onRequestClose.
  const dialogFn = findFunctionDeclaration(sf, "TeamDialog");
  assert.ok(dialogFn, "Expected TeamDialog()");
  const param0 = dialogFn.parameters[0];
  assert.ok(param0 && ts.isObjectBindingPattern(param0.name));
  const maxWidthBinding = param0.name.elements.find((el) => el.name.getText(sf) === "maxWidth");
  assert.equal(
    maxWidthBinding?.initializer ? getNumericLiteral(maxWidthBinding.initializer) : null,
    1040,
    "TeamDialog default maxWidth must be 1040",
  );

  let hasVisibleGuard = false;
  visit(dialogFn, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(sf) === "visible" &&
      node.initializer &&
      node.initializer.getText(sf) === "open && !suspended"
    ) {
      hasVisibleGuard = true;
    }
  });
  assert.equal(hasVisibleGuard, true, "TeamDialog must compute visible = open && !suspended");

  const handleKeyDown = findFunctionDeclaration(dialogFn, "handleKeyDown");
  assert.ok(handleKeyDown, "TeamDialog must define handleKeyDown");
  const keyText = handleKeyDown.getText(sf);
  assert.match(keyText, /"Escape"/);
  assert.match(keyText, /\bonRequestClose\(\)/);

  // overlayRoot handles Escape via onKeyDown, and backdrop is non-tabbable and hidden from a11y.
  let overlayRootEl = null;
  let backdropEl = null;
  visit(dialogFn, (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const tag = getJsxTagName(node);
    const styleText = getJsxAttr(node, "style")?.getText(sf) ?? "";
    if (tag === "KeyAwareView" && /styles\.overlayRoot/.test(styleText)) {
      overlayRootEl = node;
    } else if (tag === "Pressable" && /styles\.backdrop/.test(styleText)) {
      backdropEl = node;
    }
  });
  assert.ok(overlayRootEl, "Expected <KeyAwareView style={styles.overlayRoot}>");
  const onKeyDownAttr = getJsxAttr(overlayRootEl, "onKeyDown");
  assert.equal(
    onKeyDownAttr?.initializer && ts.isJsxExpression(onKeyDownAttr.initializer)
      ? onKeyDownAttr.initializer.expression?.getText(sf)
      : null,
    "handleKeyDown",
    "overlayRoot must attach onKeyDown={handleKeyDown}",
  );
  assert.ok(backdropEl, "Expected <Pressable style={styles.backdrop}>");
  const accessibleAttr = getJsxAttr(backdropEl, "accessible");
  assert.equal(
    accessibleAttr?.initializer && ts.isJsxExpression(accessibleAttr.initializer)
      ? accessibleAttr.initializer.expression?.getText(sf)
      : null,
    "false",
    "backdrop Pressable must pass accessible={false}",
  );
  assert.ok(getJsxAttr(backdropEl, "aria-hidden"), "backdrop Pressable must pass aria-hidden");
  assert.equal(
    getJsxAttr(backdropEl, "tabIndex")?.initializer
      ? getNumericLiteral(getJsxAttr(backdropEl, "tabIndex").initializer)
      : null,
    -1,
    "backdrop Pressable must pass tabIndex={-1}",
  );
  assert.equal(
    getJsxAttr(backdropEl, "accessibilityRole"),
    undefined,
    "backdrop Pressable must not declare accessibilityRole",
  );

  // Modal.Content is keyed on isConfirming, and focus effect re-runs when confirmation toggles.
  let modalContentEl = null;
  visit(dialogFn, (node) => {
    if (
      !modalContentEl &&
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      getJsxTagName(node) === "Modal.Content"
    ) {
      modalContentEl = node;
    }
  });
  assert.ok(modalContentEl, "Expected <Modal.Content> in TeamDialog");
  assert.match(
    getJsxAttr(modalContentEl, "key")?.getText(sf) ?? "",
    /isConfirming\s*\?\s*"confirm"\s*:\s*"content"/,
    'Modal.Content must pass key={isConfirming ? "confirm" : "content"}',
  );

  let foundFocusEffect = false;
  visit(dialogFn, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "useEffect" &&
      node.arguments.length === 2 &&
      ts.isArrayLiteralExpression(node.arguments[1]) &&
      node.arguments[0].getText(sf).includes("dialogRef.current?.focus")
    ) {
      foundFocusEffect = true;
      const deps = node.arguments[1].elements.map((el) => el.getText(sf));
      assert.ok(
        deps.includes("isConfirming"),
        `TeamDialog focus useEffect must include isConfirming, got [${deps.join(", ")}]`,
      );
    }
  });
  assert.equal(foundFocusEffect, true, "Expected dialogRef focus useEffect in TeamDialog");
});

test("host-data.ts sync hub invalidates projectSummaries on project/sync events and resolveEngineerModelSummary formats modes cleanly", () => {
  assert.deepEqual(
    TEAM_QUERY_KEYS.projectSummaries.slice(0, TEAM_DATA_ROOT.length),
    TEAM_DATA_ROOT,
  );

  let capturedListener = null;
  let unsubscribed = false;
  const mockClient = {
    subscribe(_contract, _input, listener) {
      capturedListener = listener;
      return Object.assign(
        () => {
          unsubscribed = true;
        },
        { ready: Promise.resolve() },
      );
    },
  };

  const invalidated = [];
  const mockQueryClient = {
    invalidateQueries({ queryKey }) {
      invalidated.push(queryKey);
      return Promise.resolve();
    },
  };

  const hub = createTeamSyncHub(mockClient);
  const detach = hub.attachQueryClient(mockQueryClient);

  try {
    assert.ok(capturedListener, "Expected sync hub to subscribe to teamChangedSubscription");

    invalidated.length = 0;
    capturedListener({ reason: "project", timestamp: 1 });
    assert.deepEqual(invalidated, [
      TEAM_QUERY_KEYS.projectTeams,
      TEAM_QUERY_KEYS.projectSummaries,
      TEAM_QUERY_KEYS.workspaceTeams,
      TEAM_KNOWLEDGE_ROOT,
      TEAM_DRIFT_ROOT,
      TEAM_ROLE_PREVIEW_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "engineers", timestamp: 2 });
    assert.deepEqual(invalidated, [
      TEAM_QUERY_KEYS.engineers,
      TEAM_QUERY_KEYS.workspaceTeams,
      TEAM_KNOWLEDGE_ROOT,
      TEAM_DRIFT_ROOT,
      TEAM_ROLE_PREVIEW_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "agent_lifecycle", workspaceId: "ws_1", timestamp: 3 });
    assert.deepEqual(invalidated, [
      TEAM_QUERY_KEYS.workspaceTeam("ws_1"),
      TEAM_DRIFT_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "agent_lifecycle", timestamp: 4 });
    assert.deepEqual(invalidated, [
      TEAM_QUERY_KEYS.workspaceTeams,
      TEAM_DRIFT_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "knowledge", timestamp: 5 });
    assert.deepEqual(invalidated, [
      TEAM_KNOWLEDGE_ROOT,
      TEAM_JOURNAL_ROOT,
      TEAM_DRIFT_ROOT,
      TEAM_ROLE_PREVIEW_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "dream", timestamp: 6 });
    assert.deepEqual(invalidated, [
      TEAM_KNOWLEDGE_ROOT,
      TEAM_JOURNAL_ROOT,
      TEAM_DRIFT_ROOT,
      TEAM_ROLE_PREVIEW_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "settings", timestamp: 7 });
    assert.deepEqual(invalidated, [
      TEAM_DREAM_SETTINGS_ROOT,
      TEAM_KNOWLEDGE_ROOT,
      TEAM_DRIFT_ROOT,
    ]);

    invalidated.length = 0;
    capturedListener({ reason: "sync", timestamp: 8 });
    assert.deepEqual(invalidated, [TEAM_DATA_ROOT]);
  } finally {
    detach();
    hub.dispose();
  }
  assert.equal(unsubscribed, true);

  // hostId-scoped catalog query keys include the hostId segment
  assert.ok(TEAM_QUERY_KEYS.projects("h1").includes("h1"));
  assert.ok(TEAM_QUERY_KEYS.agentProfiles("h1").includes("h1"));
  assert.ok(TEAM_QUERY_KEYS.providers("h1").includes("h1"));
  assert.ok(TEAM_QUERY_KEYS.providerModels("codex", "/repo", "h1").includes("h1"));
  assert.ok(TEAM_QUERY_KEYS.providerModes("codex", "/repo", "h1").includes("h1"));
  assert.ok(TEAM_QUERY_KEYS.providerControls("codex", "m", "", "", "{}", "/repo", "h1").includes("h1"));

  // resolveEngineerModelSummary across custom & profile modes.
  assert.deepEqual(
    resolveEngineerModelSummary(
      makeEngineer({
        modelConfigMode: "custom",
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        modeId: "full-access",
      }),
    ),
    { provider: "codex", label: "codex/gpt-5.4 · high · full-access" },
  );

  assert.deepEqual(
    resolveEngineerModelSummary(makeEngineer({ modelConfigMode: "custom", provider: "  " })),
    { provider: "", label: "Default provider" },
  );

  assert.deepEqual(
    resolveEngineerModelSummary(
      makeEngineer({
        modelConfigMode: "profile",
        agentProfileId: "prof_1",
        provider: "",
        model: "",
      }),
      [
        {
          id: "prof_1",
          name: "Fast",
          provider: "claude",
          model: "sonnet-4",
          thinkingOptionId: "medium",
        },
      ],
    ),
    { provider: "claude", label: "Fast (claude/sonnet-4 · medium)" },
  );

  assert.deepEqual(
    resolveEngineerModelSummary(
      makeEngineer({
        modelConfigMode: "profile",
        agentProfileId: "prof_missing",
        provider: "codex",
      }),
      [],
    ),
    { provider: "codex", label: "Profile: prof_missing" },
  );

  assert.deepEqual(
    resolveEngineerModelSummary(
      makeEngineer({ modelConfigMode: "profile", agentProfileId: "" }),
      [],
    ),
    { provider: "", label: "Profile not selected" },
  );
});

test("knowledge-data.ts helpers normalize targets, format labels/bytes, build query keys, and classify conflict errors", () => {
  assert.equal(canonicalProjectPath("/repo/path///"), "/repo/path");
  assert.equal(canonicalProjectPath("/"), "/");
  assert.equal(canonicalProjectPath("C:\\\\\\"), "C:\\");

  const projTarget = normalizeKnowledgeTarget({
    scope: "project",
    projectPath: " /repo/app/// ",
    engineerSlug: " fe ",
  });
  assert.deepEqual(projTarget, {
    scope: "project",
    projectPath: "/repo/app",
    engineerSlug: "fe",
  });
  assert.deepEqual(knowledgeTargetKeyParts(projTarget), ["project", "/repo/app", "fe"]);
  assert.equal(knowledgeTargetSignature("host1", projTarget), "host1:project::/repo/app::fe");
  assert.equal(knowledgeTargetSignature("host1", null), "host1:none");

  const globalTarget = normalizeKnowledgeTarget({ scope: "global", engineerSlug: " be " });
  assert.deepEqual(globalTarget, { scope: "global", engineerSlug: "be" });
  assert.deepEqual(knowledgeTargetKeyParts({ scope: "shared" }), ["shared"]);

  assert.equal(knowledgeFileKey({ kind: "memory" }), "memory");
  assert.equal(knowledgeFileKey({ kind: "topic", id: "perf" }), "topic:perf");
  assert.equal(knowledgeFileKey({ kind: "skill", id: "deploy", path: "SKILL.md" }), "skill:deploy:SKILL.md");
  assert.equal(
    knowledgeFilesEqual(
      { kind: "skill", id: "deploy", path: "SKILL.md" },
      { kind: "skill", id: "deploy", path: "SKILL.md" },
    ),
    true,
  );
  assert.equal(knowledgeFilesEqual({ kind: "memory" }, { kind: "decisions" }), false);
  assert.equal(knowledgeFilesEqual(null, null), true);
  assert.equal(knowledgeFilesEqual({ kind: "memory" }, null), false);

  assert.equal(formatKnowledgeFileLabel({ kind: "memory" }), "memory.md");
  assert.equal(formatKnowledgeFileLabel({ kind: "decisions" }), "decisions.md");
  assert.equal(formatKnowledgeFileLabel({ kind: "archive" }), "decisions-archive.md");
  assert.equal(formatKnowledgeFileLabel({ kind: "topic", id: "arch" }), "memory/arch.md");
  assert.equal(
    formatKnowledgeFileLabel({ kind: "skill", id: "deploy", path: "scripts/run.sh" }),
    "skills/deploy/scripts/run.sh",
  );

  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB");
  assert.equal(formatBytes(-5), "0 B");

  assert.equal(getErrorMessage(new Error("boom")), "boom");
  assert.equal(getErrorMessage("raw text"), "raw text");

  assert.equal(isConflictError({ code: "CONFLICT", message: "nope" }), true);
  assert.equal(isConflictError(new Error("CONFLICT: stale")), true);
  assert.equal(isConflictError(new Error("conflict: revision mismatch")), true);
  assert.equal(
    isConflictError(new Error('INVALID: Path "/repo/conflict/memory.md" escapes root')),
    false,
  );
  assert.equal(
    isConflictError(new Error("Failed to read skills/conflict-resolver/SKILL.md")),
    false,
  );
  assert.equal(isConflictError(new Error("Revision mismatch without code prefix")), false);
  assert.equal(isConflictError(new Error("DISABLED: off")), false);
  assert.equal(isConflictError(new Error("INVALID: bad path")), false);
  assert.equal(isConflictError(new Error("UNAVAILABLE: down")), false);

  assert.deepEqual(
    KNOWLEDGE_QUERY_KEYS.list("h1", projTarget),
    [...TEAM_KNOWLEDGE_ROOT, "h1", "project", "/repo/app", "fe", "list"],
  );
  assert.deepEqual(
    KNOWLEDGE_QUERY_KEYS.journalEntry("h1", globalTarget, "e1"),
    [...TEAM_JOURNAL_ROOT, "h1", "global", "be", "entry", "e1"],
  );
  assert.deepEqual(
    KNOWLEDGE_QUERY_KEYS.dreamSettings("h1"),
    [...TEAM_DREAM_SETTINGS_ROOT, "h1"],
  );
  assert.deepEqual(
    KNOWLEDGE_QUERY_KEYS.contextDrift("h1", "ws1", "a1"),
    [...TEAM_DRIFT_ROOT, "h1", "ws1", "a1"],
  );
});

test("journal-view.tsx diff and formatting helpers work cleanly (real transpiled module)", () => {
  const { source } = parseTsx("client/journal-view.tsx");
  const augmented = `${source}\nexport { computeBoundedLineDiff as __test_diff, describeChangeKind as __test_kind, formatEnabledLabel as __test_enabled, formatSourceMeta as __test_source };`;
  const { outputText } = ts.transpileModule(augmented, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const stubs = {
    react: { createElement: () => null, memo: (c) => c, useEffect: () => {}, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Platform: { select: (obj) => obj.default ?? obj.ios },
      Pressable: "Pressable",
      StyleSheet: { create: (o) => o },
      Switch: "Switch",
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": { useRpc: () => () => {} },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", useToast: () => ({ show: () => {}, error: () => {} }) },
    "../shared/rpc": { journalListRpc: {} },
    "./i18n": {
      defaultEnglishT,
      useTeamTranslation: () => ({ locale: "en", t: defaultEnglishT }),
    },
    "./knowledge-data": {
      formatKnowledgeFileLabel,
      getErrorMessage,
      isConflictError,
      knowledgeTargetSignature,
      normalizeKnowledgeTarget,
      useJournalEntry: () => ({}),
      useJournalList: () => ({}),
      useJournalUndo: () => ({}),
    },
    "./team-ui": { MONOSPACE_FONT: "monospace" },
  };

  const mod = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (spec) => {
      if (spec in stubs) return stubs[spec];
      throw new Error(`Unexpected import in journal-view.tsx: ${spec}`);
    },
    mod.exports,
    mod,
  );

  const { __test_diff, __test_kind, __test_enabled, __test_source } = mod.exports;

  // Context collapsing + CRLF normalization
  const before = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\r\n");
  const afterLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
  afterLines[10] = "line-11-changed";
  const diff = __test_diff(before, afterLines.join("\n"));
  assert.equal(diff.mode, "diff");
  assert.ok(diff.lines.some((l) => l.kind === "remove" && l.text === "line-11"));
  assert.ok(diff.lines.some((l) => l.kind === "add" && l.text === "line-11-changed"));
  assert.ok(diff.lines.some((l) => l.kind === "ellipsis" && l.omitted > 0));

  // Large file fallback (> 400 lines)
  const bigA = Array.from({ length: 250 }, (_, i) => `a-${i}`).join("\n");
  const bigB = Array.from({ length: 250 }, (_, i) => `b-${i}`).join("\n");
  const stacked = __test_diff(bigA, bigB);
  assert.equal(stacked.mode, "stacked");
  assert.equal(stacked.beforeLines.length, 250);
  assert.equal(stacked.afterLines.length, 250);

  // 1-line edit inside a 200-line file renders a real unified diff (not stacked)
  const before200 = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`);
  const after200 = [...before200];
  after200[99] = "line-100-edited";
  const diff200 = __test_diff(before200.join("\n"), after200.join("\n"));
  assert.equal(diff200.mode, "diff");
  assert.ok(diff200.lines.some((l) => l.kind === "remove" && l.text === "line-100"));
  assert.ok(diff200.lines.some((l) => l.kind === "add" && l.text === "line-100-edited"));
  assert.ok(diff200.lines.filter((l) => l.kind === "ellipsis").length >= 2);

  assert.equal(__test_kind({ file: { kind: "memory" }, before: null, after: "x" }), "Created");
  assert.equal(__test_kind({ file: { kind: "memory" }, before: "x", after: null }), "Deleted");
  assert.equal(__test_kind({ file: { kind: "memory" }, before: "x", after: "y" }), "Modified");
  assert.equal(
    __test_kind({ file: { kind: "skill", id: "s", path: "SKILL.md" }, before: "x", after: "x", beforeEnabled: false, afterEnabled: true }),
    "Activation",
  );
  assert.equal(__test_kind({ file: { kind: "memory" }, before: "x", after: "x" }), "Updated");

  assert.equal(__test_enabled(true), "Active");
  assert.equal(__test_enabled(false), "Pending");
  assert.equal(__test_enabled(undefined), "Unset");

  assert.equal(__test_source("dream").label, "Dream");
  assert.equal(__test_source("undo").label, "Undo");
  assert.equal(__test_source("disk").label, "Disk");
});

test("project-assignments.tsx preserves memory/mute/skills flags across cloning, equality, and staged mutations", () => {
  const { source, sf } = parseTsx("client/project-assignments.tsx");
  const augmented = `${source}\nexport { cloneAssignment as __test_cloneAssignment, cloneProjectConfig as __test_cloneProjectConfig, configsEqual as __test_configsEqual };`;
  const { outputText } = ts.transpileModule(augmented, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const stubs = {
    react: { createElement: () => null, useEffect: () => {}, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] },
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      Platform: { select: (obj) => obj.default ?? obj.ios },
      Pressable: "Pressable",
      StyleSheet: { create: (o) => o },
      Switch: "Switch",
      Text: "Text",
      View: "View",
    },
    "@getpaseo/plugin/client": { useProjects: () => [] },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ProjectIcon: "ProjectIcon", ProviderIcon: "ProviderIcon", ScrollView: "ScrollView", SettingsCard: "SettingsCard", SettingsSection: "SettingsSection", SettingsSwitch: "SettingsSwitch", TextInput: "TextInput", useToast: () => ({}) },
    "../shared/types": { isGlobalMemoryIncluded, isProjectMemoryEnabled, isProjectSkillsEnabled },
    "./host-data": { getErrorMessage, resolveEngineerModelSummary, useAgentProfiles: () => ({}), useEngineersList: () => ({}), useProjectsList: () => ({}), useProjectSummaries: () => ({}), useProjectTeam: () => ({}), useSaveProjectTeam: () => ({}) },
    "./i18n": {
      defaultEnglishT,
      useTeamTranslation: () => ({ locale: "en", t: defaultEnglishT }),
    },
    "./knowledge-manager": { KnowledgeManagerDialog: "KnowledgeManagerDialog" },
    "./team-dialog": { DiscardConfirmation: "DiscardConfirmation", TeamDialog: "TeamDialog" },
    "./team-ui": { CollapsibleSectionHeader: "CollapsibleSectionHeader", GuildTagBadge: "GuildTagBadge", TeamErrorBanner: "TeamErrorBanner", TeamLoadingBox: "TeamLoadingBox" },
  };

  const mod = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (spec) => {
      if (spec in stubs) return stubs[spec];
      throw new Error(`Unexpected import in project-assignments.tsx: ${spec}`);
    },
    mod.exports,
    mod,
  );

  const { __test_cloneAssignment, __test_cloneProjectConfig, __test_configsEqual } = mod.exports;

  const original = {
    instructions: "Use strict types.",
    default: true,
    projectMemoryEnabled: true,
    muteGlobalMemory: false,
    projectSkillsEnabled: false,
  };
  const cloned = __test_cloneAssignment(original);
  assert.deepEqual(cloned, original);
  assert.equal(cloned.muteGlobalMemory, false);
  assert.equal(cloned.projectSkillsEnabled, false);

  const cfgA = __test_cloneProjectConfig({ version: 1, engineers: { fe: original } });
  const cfgB = __test_cloneProjectConfig({ version: 1, engineers: { fe: { ...original } } });
  assert.equal(__test_configsEqual(cfgA, cfgB), true);
  cfgB.engineers.fe.projectMemoryEnabled = false;
  assert.equal(__test_configsEqual(cfgA, cfgB), false);

  // Omitted flags compare equal to explicit default-ON values
  const omittedCfg = { version: 1, engineers: { fe: { instructions: "x" } } };
  const explicitOnCfg = {
    version: 1,
    engineers: {
      fe: {
        instructions: "x",
        projectMemoryEnabled: true,
        muteGlobalMemory: false,
        projectSkillsEnabled: true,
      },
    },
  };
  assert.equal(__test_configsEqual(omittedCfg, explicitOnCfg), true);
  assert.equal(
    __test_configsEqual(omittedCfg, {
      version: 1,
      engineers: { fe: { instructions: "x", muteGlobalMemory: true } },
    }),
    false,
  );
  assert.equal(
    __test_configsEqual(omittedCfg, {
      version: 1,
      engineers: { fe: { instructions: "x", projectSkillsEnabled: false } },
    }),
    false,
  );

  // AST checks: handlers use cloneAssignment and stage via setDraftConfig only
  const dialogFn = findFunctionDeclaration(sf, "ProjectAssignmentEditor");
  assert.ok(dialogFn);
  for (const fnName of ["handleToggleDefault", "handleInstructionsChange", "handleAssignmentFlagChange"]) {
    const fn = findFunctionDeclaration(dialogFn, fnName);
    assert.ok(fn, `Expected ${fnName}`);
    const body = fn.getText(sf);
    assert.match(body, /\bcloneAssignment\(/, `${fnName} must cloneAssignment to preserve sibling flags`);
    assert.match(body, /\bsetDraftConfig\(/, `${fnName} must stage via setDraftConfig`);
    assert.doesNotMatch(body, /saveProjectTeam/, `${fnName} must not save immediately`);
  }
});

test("engineer-editor, knowledge-manager, dream-settings, and context-drift-notice uphold UI invariants", () => {
  // engineer-editor.tsx: global switches, draft spread on save, KnowledgeManagerDialog
  const { sf: editorSf } = parseTsx("client/engineer-editor.tsx");
  const editorText = editorSf.getText(editorSf);
  assert.match(editorText, /globalMemoryEnabled/);
  assert.match(editorText, /globalSkillsEnabled/);
  assert.match(editorText, /<KnowledgeManagerDialog\b/);
  const editorFn = findFunctionDeclaration(editorSf, "EngineerEditorModal");
  const saveFn = findFunctionDeclaration(editorFn, "handleSave");
  assert.match(saveFn.getText(editorSf), /\.\.\.draft\b/);

  // knowledge-manager.tsx: CONFLICT preserves unsaved editorText and triggers reload button
  const { sf: kmSf } = parseTsx("client/knowledge-manager.tsx");
  const kmFn = findFunctionDeclaration(kmSf, "KnowledgeManager");
  const kmSave = findFunctionDeclaration(kmFn, "handleSaveFile");
  assert.ok(kmSave);
  const kmSaveText = kmSave.getText(kmSf);
  assert.match(kmSaveText, /isConflictError\(error\)/);
  assert.match(kmSaveText, /setEditorConflict\(true\)/);
  assert.doesNotMatch(kmSaveText, /setEditorText\(""\)/);
  assert.ok(findFunctionDeclaration(kmFn, "handleReloadSelectedFile"));

  // dream-settings.tsx: CONFLICT sets isConflict(true) and exposes handleReload
  const { sf: dreamSf } = parseTsx("client/dream-settings.tsx");
  const dreamFn = findFunctionDeclaration(dreamSf, "DreamSettingsCard");
  assert.ok(dreamFn);
  const dreamSave = findFunctionDeclaration(dreamFn, "handleSave");
  assert.match(dreamSave.getText(dreamSf), /isConflictError\(error\)/);
  assert.match(dreamSave.getText(dreamSf), /setIsConflict\(true\)/);
  assert.ok(findFunctionDeclaration(dreamFn, "handleReload"));

  // context-drift-notice.tsx & index.client.tsx
  const { sf: driftSf } = parseTsx("client/context-drift-notice.tsx");
  const driftText = driftSf.getText(driftSf);
  assert.match(driftText, /!hasEngineer\s*\|\|\s*!driftQuery\.data\?\.stale\s*\|\|\s*!engineerSlug/);
  assert.match(driftText, /forceNew:\s*true/);

  const { sf: indexSf } = parseTsx("index.client.tsx");
  assert.match(indexSf.getText(indexSf), /id:\s*"context-drift"/);
  assert.match(indexSf.getText(indexSf), /createContextDriftPill/);

  let settingsScreenRegistration = null;
  visit(indexSf, (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(indexSf) === "client.addSettingsScreen" &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      settingsScreenRegistration = node.arguments[0];
    }
  });
  assert.ok(settingsScreenRegistration, "Expected client.addSettingsScreen({...}) in index.client.tsx");
  assert.equal(
    getObjectProp(settingsScreenRegistration, "id")?.getText(indexSf),
    '"general"',
    'addSettingsScreen id must be "general"',
  );
  assert.equal(
    getObjectProp(settingsScreenRegistration, "icon")?.getText(indexSf),
    '"Users"',
    'addSettingsScreen icon must be "Users"',
  );
  assert.equal(
    getObjectProp(settingsScreenRegistration, "Component")?.getText(indexSf),
    "createEngineeringTeamSettingsScreen(client)",
    "addSettingsScreen Component must use createEngineeringTeamSettingsScreen(client)",
  );

  // KnowledgeManagerDialog forwards dialog to KnowledgeManager; legacy mirror props are removed.
  const kmText = kmSf.getText(kmSf);
  assert.equal(kmText.includes("onDirtyChange"), false, "Legacy onDirtyChange mirror must remain removed");
  assert.equal(kmText.includes("closeRequestToken"), false, "Legacy closeRequestToken mirror must remain removed");
  const kmDialogFn = findFunctionDeclaration(kmSf, "KnowledgeManagerDialog");
  assert.ok(kmDialogFn, "Expected KnowledgeManagerDialog()");
  let kmInnerEl = null;
  visit(kmDialogFn, (node) => {
    if (
      !kmInnerEl &&
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      getJsxTagName(node) === "KnowledgeManager"
    ) {
      kmInnerEl = node;
    }
  });
  assert.ok(kmInnerEl, "KnowledgeManagerDialog must render <KnowledgeManager>");
  assert.ok(
    getJsxAttr(kmInnerEl, "dialog"),
    "KnowledgeManagerDialog must forward dialog prop to <KnowledgeManager>",
  );
});

test("project-assignments, engineer-editor, knowledge-manager, and dream-settings match cleaned-up Memory & Skills layout, labels, and ordering", () => {
  const getStringAttr = (sf, node, name) => {
    const attr = getJsxAttr(node, name);
    if (!attr?.initializer) return null;
    if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
    return attr.initializer.getText(sf);
  };

  // project-assignments.tsx
  const { sf: projSf } = parseTsx("client/project-assignments.tsx");
  const projText = projSf.getText(projSf);
  assert.equal(projText.includes("Mute Global Memory"), false, "Should not use negative 'Mute Global Memory' label");
  assert.equal(projText.includes("Use Global Memory"), false, "Should use 'Global Memory & Decisions' label");
  assert.match(projText, /expandedSlugs[\s\S]{0,120}\(\) => new Set\(\)/);
  assert.match(projText, /setExpandedSlugs\(new Set\(\)\)/);
  assert.match(projText, /isProjectMemoryEnabled\(assignment\)/);
  assert.match(projText, /isGlobalMemoryIncluded\(assignment\)/);
  assert.match(projText, /isProjectSkillsEnabled\(assignment\)/);
  assert.match(projText, /visibleEngineers\.map/);
  assert.equal(projText.includes("unassignedEngineers.map"), false, "Should render one unified engineer list");

  let projDisclosureBtn = null;
  const projSwitches = new Map();
  visit(projSf, (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const tag = getJsxTagName(node);
    if (tag === "Pressable") {
      const a11yLabel = getStringAttr(projSf, node, "accessibilityLabel") ?? "";
      if (a11yLabel.includes("project.settingsFor") || a11yLabel.includes("Project settings for")) {
        projDisclosureBtn = node;
      }
    } else if (tag === "SettingsSwitch") {
      const label = getStringAttr(projSf, node, "label");
      if (label) projSwitches.set(label, node);
    }
  });

  assert.ok(projDisclosureBtn, 'Expected row disclosure <Pressable accessibilityLabel={t("project.settingsFor", ...)} />');
  assert.match(
    getJsxAttr(projDisclosureBtn, "accessibilityState")?.getText(projSf) ?? "",
    /expanded/,
  );

  const findSwitch = (map, key, literal) => {
    for (const [label, node] of map.entries()) {
      if (label === literal || label.includes(key)) return node;
    }
    return undefined;
  };
  const projMemorySwitch = findSwitch(projSwitches, "project.projectMemoryLabel", "Project Memory & Decisions");
  const projSkillsSwitch = findSwitch(projSwitches, "project.projectSkillsLabel", "Project Skills");
  const globalMemorySwitch = findSwitch(projSwitches, "common.globalMemoryLabel", "Global Memory & Decisions");
  assert.ok(projMemorySwitch, 'Expected <SettingsSwitch label={t("project.projectMemoryLabel")} />');
  assert.ok(projSkillsSwitch, 'Expected <SettingsSwitch label={t("project.projectSkillsLabel")} />');
  assert.ok(globalMemorySwitch, 'Expected <SettingsSwitch label={t("common.globalMemoryLabel")} />');

  assert.match(getJsxAttr(projMemorySwitch, "value")?.getText(projSf) ?? "", /isProjectMemoryEnabled\(assignment\)/);
  assert.match(
    getJsxAttr(projMemorySwitch, "onValueChange")?.getText(projSf) ?? "",
    /"projectMemoryEnabled",\s*nextVal/,
  );
  assert.match(getJsxAttr(projSkillsSwitch, "value")?.getText(projSf) ?? "", /isProjectSkillsEnabled\(assignment\)/);
  assert.match(
    getJsxAttr(projSkillsSwitch, "onValueChange")?.getText(projSf) ?? "",
    /"projectSkillsEnabled",\s*nextVal/,
  );
  assert.match(getJsxAttr(globalMemorySwitch, "value")?.getText(projSf) ?? "", /isGlobalMemoryIncluded\(assignment\)/);
  assert.match(
    getJsxAttr(globalMemorySwitch, "onValueChange")?.getText(projSf) ?? "",
    /"muteGlobalMemory",\s*!nextVal/,
  );
  assert.ok(
    projMemorySwitch.getStart(projSf) < projSkillsSwitch.getStart(projSf) &&
      projSkillsSwitch.getStart(projSf) < globalMemorySwitch.getStart(projSf),
    "Expected Memory & Skills switches ordered: Project Memory & Decisions -> Project Skills -> Global Memory & Decisions",
  );

  // engineer-editor.tsx
  const { sf: editorSf } = parseTsx("client/engineer-editor.tsx");
  const editorText = editorSf.getText(editorSf);
  assert.match(editorText, /\[knowledgeSectionExpanded,\s*setKnowledgeSectionExpanded\]\s*=\s*useState\(false\)/);
  assert.match(editorText, /setKnowledgeSectionExpanded\(false\)/);
  assert.match(editorText, /const globalMemoryOn = isGlobalMemoryEnabled\(draft\)/);
  assert.match(editorText, /const globalSkillsOn = isGlobalSkillsEnabled\(draft\)/);
  assert.equal(editorText.includes("Selected profile"), false, "Should remove redundant 'Selected profile' row");
  assert.equal(editorText.includes("Active provider"), false, "Should remove redundant 'Active provider' row");

  let editorMemorySection = null;
  visit(editorSf, (node) => {
    if (ts.isJsxElement(node) && getJsxTagName(node.openingElement) === "SettingsSection") {
      const title = getStringAttr(editorSf, node.openingElement, "title") ?? "";
      if (title === "Memory & Skills" || title.includes("engineerEditor.sectionMemorySkills")) {
        editorMemorySection = node;
      }
    }
  });
  assert.ok(editorMemorySection, 'Expected <SettingsSection title={t("engineerEditor.sectionMemorySkills")}> in engineer-editor.tsx');

  let editorCollapsibleHeader = null;
  const editorSwitches = new Map();
  visit(editorMemorySection, (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const tag = getJsxTagName(node);
    if (tag === "CollapsibleSectionHeader") {
      const title = getStringAttr(editorSf, node, "title") ?? "";
      if (title === "Global Memory & Skills" || title.includes("engineerEditor.globalMemorySkillsTitle")) {
        editorCollapsibleHeader = node;
      }
    } else if (tag === "SettingsSwitch") {
      const label = getStringAttr(editorSf, node, "label");
      if (label) editorSwitches.set(label, node);
    }
  });
  assert.ok(editorCollapsibleHeader, 'Expected <CollapsibleSectionHeader title={t("engineerEditor.globalMemorySkillsTitle")} />');
  assert.match(
    getJsxAttr(editorCollapsibleHeader, "expanded")?.getText(editorSf) ?? "",
    /knowledgeSectionExpanded/,
  );
  const editorGlobalMemorySwitch = findSwitch(editorSwitches, "common.globalMemoryLabel", "Global Memory & Decisions");
  const editorGlobalSkillsSwitch = findSwitch(editorSwitches, "engineerEditor.globalSkillsLabel", "Global Skills");
  assert.ok(editorGlobalMemorySwitch, 'Expected <SettingsSwitch label={t("common.globalMemoryLabel")} /> in engineer-editor.tsx');
  assert.ok(editorGlobalSkillsSwitch, 'Expected <SettingsSwitch label={t("engineerEditor.globalSkillsLabel")} /> in engineer-editor.tsx');
  assert.match(getJsxAttr(editorGlobalMemorySwitch, "value")?.getText(editorSf) ?? "", /globalMemoryOn/);
  assert.match(getJsxAttr(editorGlobalSkillsSwitch, "value")?.getText(editorSf) ?? "", /globalSkillsOn/);

  // knowledge-manager.tsx
  const { sf: kmSf } = parseTsx("client/knowledge-manager.tsx");
  const kmText = kmSf.getText(kmSf);
  assert.equal(
    kmText.includes("knowledge.skillsCount"),
    true,
    "Expected localized Skills count heading/tab in knowledge-manager.tsx",
  );
  assert.doesNotMatch(kmText, /scopeDisplayLabel\([^)]*\)\}s/, "Should not pluralize scopeDisplayLabel(...) with 's'");

  // dream-settings.tsx
  const { sf: dreamSf } = parseTsx("client/dream-settings.tsx");
  const dreamText = dreamSf.getText(dreamSf);
  assert.equal(dreamText.includes("Selected profile"), false, "Should remove redundant 'Selected profile' row");
  assert.equal(dreamText.includes("Active provider"), false, "Should remove redundant 'Active provider' row");
});

test("no hardcoded fontFamily: 'monospace' string literals exist in client/ or index.client.tsx", () => {
  const files = [...collectClientSourceFiles("client"), "index.client.tsx"].sort();
  const violations = [];

  for (const relPath of files) {
    const { sf } = parseTsx(relPath);
    visit(sf, (node) => {
      if (!ts.isPropertyAssignment(node)) return;
      if (getPropertyNameText(node.name) !== "fontFamily") return;
      const init = node.initializer;
      if (
        (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) &&
        init.text === "monospace"
      ) {
        violations.push(`${relPath}:${getLine(sf, node.getStart(sf))}`);
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Found hardcoded fontFamily: "monospace" (use Platform.select / MONOSPACE_FONT): ${violations.join(", ")}`,
  );
});

test("host-facing Paseo registration labels across client/ and index.client.tsx use PluginMessage instead of frozen strings", () => {
  const registrationCalls = new Map([
    ["addScreen", new Set(["title"])],
    ["addSettingsScreen", new Set(["title"])],
    ["addSidebarHeaderItem", new Set(["title"])],
    ["addSidebarFooterItem", new Set(["title"])],
    ["addWorkspacePanel", new Set(["title"])],
    ["addAgentPanel", new Set(["title"])],
    ["addComposerPillItem", new Set(["title"])],
    ["addCommandCenterItem", new Set(["title"])],
    ["addHeaderButton", new Set(["title", "label"])],
    ["addSlashCommand", new Set(["description", "argumentHint"])],
    ["registerSafeSlashCommand", new Set(["description", "argumentHint"])],
  ]);

  const files = [...collectClientSourceFiles("client"), "index.client.tsx"].sort();
  const violations = [];

  function isFrozenStringExpression(expr) {
    if (
      ts.isStringLiteral(expr) ||
      ts.isNoSubstitutionTemplateLiteral(expr) ||
      ts.isTemplateExpression(expr) ||
      (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken)
    ) {
      return true;
    }
    if (ts.isCallExpression(expr)) {
      const callee = ts.isIdentifier(expr.expression)
        ? expr.expression.text
        : ts.isPropertyAccessExpression(expr.expression)
          ? expr.expression.name.text
          : null;
      if (callee === "t" || callee === "defaultEnglishT") {
        return true;
      }
    }
    return false;
  }

  function checkObjectProps(sf, relPath, objLiteral, propNames) {
    for (const prop of objLiteral.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = getPropertyNameText(prop.name);
      if (name === "button" && ts.isObjectLiteralExpression(prop.initializer)) {
        checkObjectProps(sf, relPath, prop.initializer, propNames);
        continue;
      }
      if (!name || !propNames.has(name)) continue;
      const init = prop.initializer;
      if (isFrozenStringExpression(init)) {
        violations.push(`${relPath}:${getLine(sf, init.getStart(sf))} frozen string expression for "${name}"`);
      }
    }
  }

  for (const relPath of files) {
    const { sf } = parseTsx(relPath);
    visit(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : null;
      const propNames = callee ? registrationCalls.get(callee) : undefined;
      if (!propNames) return;
      for (const arg of node.arguments) {
        if (ts.isObjectLiteralExpression(arg)) {
          checkObjectProps(sf, relPath, arg, propNames);
        }
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Found frozen string labels in Paseo registrations (use messages.message(...)): ${violations.join(", ")}`,
  );
});
