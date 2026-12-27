// Real stdio MCP + an isolated, no-allow-forms Edge frame. All probes are loopback only.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withSettingsFixture } from "./settings-smoke-fixture.mjs";
import { runZipFixtures, setSmokeLocale, smokeCopy } from "./smoke-zip-import-fixture.mjs";

const modelKey = "smoke-model-write-only-9b18754";
const webKey = "smoke-web-write-only-d817caf";
const changedKey = "smoke-uncommitted-93f27ce";
const syntheticModelKey = "smoke-env-fixture-aa06b6e9";
const model = "#settings-model-providers";
const web = "#settings-web-providers";
const modelEditor = `${model} .ms-editor`;
const webEditor = `${web} .web-settings-editor`;
const scope = "#connection-scope";
const modelTab = "#connection-tab-model";
const webTab = "#connection-tab-web";
const previewDir = fileURLToPath(new URL("../artifacts/settings-smoke/", import.meta.url));
const optionalJson = async path => {
  try { return JSON.parse(await readFile(path, "utf8")); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
};

await withSettingsFixture(async f => {
  const { address, frame, wait, click, set, visible, focus, key, width, theme, tool, calls, httpCalls, firstToken, secondToken, second, dir, globalDir } = f;
  const action = (root, name) => `${root} button[data-action="${name}"]`;
  const btn = (root, name) => click(action(root, name));
  const modelExists = id => frame(id => Array.from(d.querySelectorAll(".ms-provider h4")).some(node => node.textContent.trim() === id), id);
  const cfg = (file, location = dir()) => optionalJson(join(location, file));
  const finished = (name, from, ok) => wait(() => calls.slice(from).find(call => call.name === name && call.done && call.ok === ok), name);
  const active = selector => frame(selector => d.activeElement?.matches(selector) === true, selector);
  const value = selector => frame(selector => $(selector)?.value, selector);
  const enabled = (root, name) => frame(sel => shown($(sel)) && !$(sel).matches(":disabled, [aria-disabled=true]"), action(root, name));
  const field = (root, name) => `${root} [name="${name}"]`;
  const fill = (root, name, val) => set(field(root, name), val);
  const password = root => `${root} input[type=password]`;
  const addModelProvider = async () => {
    await wait(() => enabled(model, "add-provider"), "model add enabled");
    await btn(model, "add-provider");
  };
  const modelEdit = id => action(`${model} [data-provider-id=${JSON.stringify(id)}]`, "edit-provider");
  const editModel = id => click(modelEdit(id));
  const newCustomModel = async (id, name, url) => {
    await addModelProvider();
    await click(`${modelEditor} button[data-mode=custom]`);
    await fill(modelEditor, "id", id);
    await fill(modelEditor, "displayName", name);
    await fill(modelEditor, "baseUrl", url);
  };
  async function openSummary(selector) {
    await wait(() => visible(selector), `disclosure ${selector}`);
    if (!await frame(selector => $(selector).parentElement.open, selector)) await click(selector);
  }
  async function noOverflow(label) {
    const overflow = await frame(() => [d.documentElement, $("#stage"), $(".settings-body"), $("#settings-models"),
      ...d.querySelectorAll(".ms-card, .ms-editor, .web-settings-item, .web-settings-editor, .web-settings-routes")]
      .filter(shown).filter(el => el.scrollWidth > el.clientWidth).map(el => `${el.tagName}.${el.className}:${el.scrollWidth}/${el.clientWidth}`));
    assert.deepEqual(overflow, [], `${label}: horizontal overflow`);
    const clipped = await frame(() => Array.from(d.querySelectorAll(".ms-provider-actions button, .web-settings-item button"))
      .filter(shown).some(button => { const rect = button.getBoundingClientRect(), clip = $(".settings-body").getBoundingClientRect(); return rect.left < clip.left || rect.right > clip.right; }));
    assert.equal(clipped, false, `${label}: row action outside settings column`);
  }

  await wait(() => frame(() => $("#board-trigger-label")?.textContent.trim() === "settings-a"), "initial board A");
  assert.equal(await f.evaluate('document.querySelector("#pane").sandbox.contains("allow-forms")'), false);
  await focus("#settings-btn"); await key("Enter");
  await wait(() => visible("#settings-appearance"), "settings opens on appearance");
  await setSmokeLocale(f);
  const copy = await smokeCopy(frame);
  await click("#settings-tab-models");
  await wait(() => visible(model), "model segment");
  assert.equal(await value(scope), "global");
  await set(scope, "workspace");
  await wait(async () => (await value(scope)) === "workspace", "workspace scope selected");
  assert.equal(await visible(web), false);
  assert.equal(calls.filter(c => c.name === "team_ui_web_config_get").length, 0, "hidden web must not load");
  await width(360); await theme("dark");
  await wait(() => frame(() => d.documentElement.dataset.theme === "dark"), "dark theme");
  await addModelProvider();
  const presets = await frame(() => {
    const select = $("[data-provider-preset]");
    return { value: select.value, count: select.options.length, groups: Array.from(select.children, group => ({
      tag: group.localName, label: group.label, options: Array.from(group.children, option => [option.value, option.textContent]),
    })) };
  });
  assert.deepEqual(presets.groups.map(({ tag, label }) => [tag, label]), [
    ["optgroup", copy("modelSettings.presetGroup.local")], ["optgroup", copy("modelSettings.presetGroup.cloud")],
  ]);
  const [local, cloud] = presets.groups.map(({ options }) => options.map(([id]) => id));
  const allIds = [...local, ...cloud];
  assert.equal(new Set(allIds).size, presets.count);
  assert(allIds.includes(presets.value), "initial preset remains selected");
  for (const ids of [local, cloud]) assert.deepEqual(ids, [...new Set(ids)].sort());
  assert.deepEqual(local, ["agy-cli", "claude-cli", "codex-cli", "dsh-cli", "gemini-cli", "lmstudio", "ollama", "opencode-cli", "vllm"]);
  assert(cloud.includes("openai") && cloud.includes("anthropic"));
  for (const { options } of presets.groups) {
    for (const [, label] of options) assert(!label.includes(" · "), `Unexpected category suffix: ${label}`);
  }
  for (const [id, label] of presets.groups[0].options) assert.equal(label, copy(`backend.providerPreset.displayName.${id}`));
  for (const viewport of [360, 400, 760]) {
    await width(viewport);
    await noOverflow(`${viewport}/dark/grouped model presets`);
  }
  await width(360);
  assert.equal(await frame(() => $(".ms-provider-advanced").open), false);
  assert.equal(await visible(`${modelEditor} input[type=url]`), false);
  assert.equal(await visible(`${modelEditor} .ms-mode`), true, "new provider chooses its configuration mode");
  assert.equal(await frame(sel => Array.from(d.querySelectorAll(`${sel} button`)).some(button => /浏览预设模型|Browse preset models/i.test(button.textContent.trim())), modelEditor), false, "no preset catalog shortcut");
  const authHint = () => frame(() => $(".ms-auth-hint").textContent);
  await set("[data-provider-preset]", "openai");
  assert((await authHint()).includes(copy("modelSettings.updateCredential.push4", { env: "OPENAI_API_KEY" })));
  await set("[data-provider-preset]", "anthropic");
  assert((await authHint()).includes(copy("modelSettings.updateCredential.push3", { env: "ANTHROPIC_API_KEY" })));
  await noOverflow("360/dark/model preset");
  await mkdir(previewDir, { recursive: true });
  await f.screenshot(join(previewDir, "model-preset-360-dark.png"));
  await openSummary(".ms-provider-advanced summary");
  await fill(modelEditor, "baseUrl", "https://different-origin.invalid/v1");
  const presetEnv = field(modelEditor, "apiKeyEnv");
  assert.equal(await value(presetEnv), "", "editing the preset origin must detach its default environment credential");
  await btn(modelEditor, "restore-preset");
  assert.equal(await value(presetEnv), "ANTHROPIC_API_KEY");
  await click(`${modelEditor} button[data-mode=custom]`);
  await set(password(modelEditor), changedKey);
  await click(`${modelEditor} button[data-mode=preset]`);
  await wait(() => visible(".ms-mode-confirm"), "mode switch asks before discarding a draft");
  assert.equal(await frame(() => $(".ms-mode [data-mode=custom]").getAttribute("aria-pressed")), "true", "mode stays while the switch is unconfirmed");
  assert.equal(await value(password(modelEditor)), changedKey);
  await btn(".ms-mode-confirm", "stay");
  assert.equal(await visible(".ms-mode-confirm"), false);
  assert.equal(await value(password(modelEditor)), changedKey, "staying keeps the typed Key in the draft");
  await click(`${modelEditor} button[data-mode=preset]`);
  await btn(".ms-mode-confirm", "switch-mode");
  assert.equal(await value(password(modelEditor)), "", "a Key entered before defining a source never enters a preset");
  assert.equal(await frame(() => $(".ms-mode [data-mode=preset]").getAttribute("aria-pressed")), "true");
  await click(`${modelEditor} button[data-mode=custom]`);
  const protocol = field(modelEditor, "protocol");
  assert.deepEqual(await frame(sel => Array.from($(sel).options, o => [o.value, o.textContent]), protocol), [
    ["openai-completions", "OpenAI Chat Completions"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic Messages"], ["google", "Gemini API"],
    ...["codex-cli", "agy-cli", "gemini-cli", "claude-cli", "opencode-cli", "dsh-cli"].map(name => [name, copy(`backend.providerPreset.displayName.${name}`)]),
  ]);
  await fill(modelEditor, "id", "local-model");
  const longName = "回环模型 · " + "LongFixtureProvider".repeat(5);
  await fill(modelEditor, "displayName", longName);
  await fill(modelEditor, "baseUrl", `${address}/broken/v1`);
  let from = calls.length;
  await btn(modelEditor, "test-connection"); await finished("team_ui_models_test", from, false);
  await wait(() => frame(sel => $(sel).textContent.match(/供应商返回 HTTP 500|Provider returned\s+HTTP 500/i), modelEditor), "model shows the bounded HTTP diagnostic");
  from = calls.length;
  await btn(modelEditor, "fetch-models"); await finished("team_ui_models_fetch", from, false);
  await wait(() => frame(sel => $(sel).textContent.match(/供应商返回 HTTP 500|Provider returned\s+HTTP 500/i), modelEditor), "catalog shows the bounded HTTP diagnostic");
  await f.assertNoSecrets();
  await fill(modelEditor, "baseUrl", `${address}/v1/${"long-segment".repeat(11)}`);
  await click(`${modelEditor} .ms-manual-toggle`);
  await fill(modelEditor, "manualModelId", "manual-fixture"); await key("Enter");
  from = calls.length;
  await btn(modelEditor, "test-connection"); await finished("team_ui_models_test", from, true);
  await wait(() => enabled(modelEditor, "fetch-models"), "test completed in UI");
  from = calls.length;
  await btn(modelEditor, "fetch-models"); await finished("team_ui_models_fetch", from, true);
  await wait(() => visible(".ms-picker input[type=search]"), "catalog picker");
  await set(`${modelEditor} .ms-picker input[type=search]`, "remote-beta");
  assert.equal(await frame(() => $(".ms-options").textContent.trim()), "remote-beta");
  await set(".ms-options input[type=checkbox]", true);
  await btn(".ms-picker", "apply-models");
  assert.equal(await cfg("models.json"), null, "test, discovery and apply must not write");
  assert.equal(await frame(() => $(".ms-models").querySelectorAll("details").length), 2);
  await openSummary(".ms-models details summary");
  await fill(modelEditor, "alias", "fixture-manual-alias");
  await fill(modelEditor, "contextWindow", "256");
  await fill(modelEditor, "maxTokens", "512");
  await fill(modelEditor, "pricing.input", "0.125");
  await fill(modelEditor, "pricing.cacheWrite", "0");
  await focus(".ms-models details summary"); await key("Enter");
  assert.equal(await frame(() => $(".ms-models details").open), false);
  const saveModel = `${modelEditor} .ms-footer .ms-primary`;
  // Keyboard activation (native Tab and Enter) with the invalid control still collapsed.
  await focus(`${modelEditor} .ms-footer button`); await key("Tab");
  assert.equal(await active(saveModel), true);
  await key("Enter");
  const max = field(modelEditor, "maxTokens");
  await wait(() => active(max), "invalid field opened and focused");
  assert.equal(await frame(() => $(".ms-models details").open), true);
  await set(max, "128");
  // Partial pricing must not silently turn the missing direction into a free rate.
  const outputRate = field(modelEditor, "pricing.output");
  from = calls.length;
  await click(saveModel);
  await wait(() => active(outputRate), "missing output price focused");
  assert.equal(await frame(sel => $(sel).getAttribute("aria-invalid"), outputRate), "true");
  assert.equal(calls.slice(from).some(call => call.name === "team_ui_models_save"), false);
  assert.equal(await cfg("models.json"), null);
  await set(outputRate, "0.25");
  const heldSave = f.delayReply("team_ui_models_save", "before");
  from = calls.length;
  await click(saveModel);
  await wait(() => heldSave.used, "slow save in flight");
  assert.equal(await frame(() => $("#connection-scope").disabled && $("#connection-tab-web").disabled && $("#board-trigger").getAttribute("aria-disabled") === "true"), true);
  assert.equal(await cfg("models.json"), null);
  heldSave.release();
  await finished("team_ui_models_save", from, true);
  await wait(() => modelExists(longName), "workspace model saved");
  const config = await cfg("models.json");
  assert.deepEqual(Object.keys(config.providers), ["local-model"]);
  assert.equal(Object.keys(config.models).length, 2);
  assert.match(JSON.stringify(config.models), /fixture-manual-alias/);
  assert.deepEqual(config.models["fixture-manual-alias"].pricing, { input: 0.125, output: 0.25, cacheWrite: 0 });
  assert.equal(config.models["fixture-manual-alias"].allowedTools.length, 12);
  assert(!Object.hasOwn(config.models["fixture-manual-alias"], "maxTurns"));
  assert.equal(await cfg("models.json", globalDir), null);
  assert.equal(await cfg("models.json", dir(second)), null);
  await noOverflow("360/dark/model long row");
  await width(760); await theme("light");
  await wait(() => frame(() => d.documentElement.dataset.theme === "light" && d.documentElement.clientWidth === 760), "760 light");
  await noOverflow("760/light/model list");
  await editModel("local-model");
  assert.equal(await value(field(modelEditor, "pricing.input")), "0.125");
  assert.equal(await value(field(modelEditor, "pricing.output")), "0.25");
  assert.equal(await value(field(modelEditor, "pricing.cacheWrite")), "0");
  assert.equal(await value(field(modelEditor, "maxTurns")), "");
  await focus(`${modelEditor} .ms-footer button`); await key("Enter");
  await wait(() => active(modelEdit("local-model")), "keyboard cancel returns focus");

  await newCustomModel("remote-model", "synthetic-credential-provider", "https://settings-model.invalid/v1");
  await set(password(modelEditor), modelKey);
  await fill(modelEditor, "displayName", modelKey); // Intentionally rejected; still in isolated memory only.
  from = calls.length;
  await click(saveModel); await finished("team_ui_models_save", from, false);
  await wait(() => enabled(modelEditor, "save"), "failed save unlocks");
  assert.equal(await value(password(modelEditor)), modelKey, "failed save retains typed Key");
  await fill(modelEditor, "displayName", "synthetic-credential-provider");
  from = calls.length;
  await click(saveModel); await finished("team_ui_models_save", from, true);
  await wait(() => modelExists("synthetic-credential-provider"), "saved credential provider");
  await editModel("remote-model");
  assert.equal(await value(password(modelEditor)), "");
  assert.match(await frame(() => $(".ms-editor input[type=password]").placeholder), /保留|leave blank to keep/i);
  assert.equal(await visible(`${modelEditor} .ms-mode`), false, "existing provider type is read-only");
  assert.match(await frame(() => $(".ms-mode-fixed").textContent), /配置方式|Configuration mode/i);
  await fill(modelEditor, "displayName", "synthetic-credential-renamed");
  from = calls.length;
  await click(saveModel); await finished("team_ui_models_save", from, true);
  await wait(() => modelExists("synthetic-credential-renamed"), "same-origin save");
  assert.equal((await cfg("models.json")).providers["remote-model"].apiKey, modelKey);
  await editModel("remote-model");
  await set(password(modelEditor), changedKey);
  await fill(modelEditor, "baseUrl", "https://changed-model.invalid/v1");
  assert.equal(await value(password(modelEditor)), "", "changed origin clears Key");
  await set(password(modelEditor), changedKey);
  await click(webTab);
  assert.equal(await visible("#connection-discard[open]"), true);
  await key("Escape");
  assert.equal(await visible("#connection-discard[open]"), false);
  assert.equal(await value(password(modelEditor)), changedKey);
  await set(scope, "global");
  assert.equal(await value(scope), "workspace", "native scope is reverted while confirmation is open");
  await click("#connection-stay");
  assert.equal(await active(scope), true);
  assert.equal(await value(password(modelEditor)), changedKey);
  // Hold a reference to the old password to check that it is explicitly cleared, not just removed.
  await frame(sel => { d.defaultView.detachedModelKey = $(sel); }, password(modelEditor));
  await click(webTab); await click("#connection-leave");
  assert.equal(await frame(() => d.defaultView.detachedModelKey.value), "");
  assert.equal(await visible(model), false);
  assert.equal(await active(webTab), true);
  await wait(() => visible(`${web} .web-settings-routes`), "web routes visible");

  await exerciseWeb();
  await exerciseGenerations();
  await f.interceptFileChooser(true);
  try {
    await runZipFixtures(f, join(previewDir, "avatar-zip-360-light.png"));
  } finally { await f.interceptFileChooser(false); }
  await f.assertNoSecrets();
  const storage = await frame(() => JSON.stringify({ local: { ...d.defaultView.localStorage }, session: { ...d.defaultView.sessionStorage } }));
  for (const part of [address, firstToken, secondToken, "synthetic-credential-renamed", "remote-beta", "local-search"]) {
    assert(!storage.includes(part), "settings parameters or token persisted in browser storage");
  }
  await exerciseRuntimePolicyPreview();

  async function exerciseWeb() {
    await runWebFixtures(f, { btn, cfg, finished, fill, noOverflow, openSummary, password, value, enabled });
  }

  async function exerciseGenerations() {
    await set(scope, "workspace");
    const priorRead = f.delayReply("team_ui_models_list");
    await focus(webTab); await key("ArrowLeft");
    await wait(() => priorRead.used, "old model read in flight");
    await click(webTab);
    await wait(() => visible(`${web} .web-settings-routes`), "web loads with prior read outstanding");
    await focus(webTab);
    const heldTrace = calls.findLast(call => call.name === "team_ui_models_list");
    priorRead.release(); await wait(() => heldTrace.done, "old model read released");
    assert.equal(await visible(model), false);
    assert.equal(await active(webTab), true);

    await click(modelTab); await wait(() => modelExists(longName), "A list reactivated");
    await editModel("local-model");
    const late = f.delayReply("team_ui_models_fetch");
    await btn(modelEditor, "fetch-models");
    await wait(() => late.used, "A discovery in flight");
    await click(webTab);
    await wait(() => visible(`${web} .web-settings-routes`), "test does not lock navigation");
    const lateTrace = calls.findLast(call => call.name === "team_ui_models_fetch");
    late.release(); await wait(() => lateTrace.done, "old discovery released");
    assert.equal(await visible(".ms-picker"), false);
    assert.equal(await active(webTab), true);

    await tool("team_ui_models_save", { view_token: secondToken, scope: "workspace", draft: { id: "board-b-model",
      displayName: "仅 B 项目模型", protocol: "openai-completions", baseUrl: `${address}/v1`, models: [] } });
    await click(modelTab); await wait(() => modelExists("synthetic-credential-renamed"), "A list loaded for board switch");
    await editModel("remote-model");
    await set(password(modelEditor), changedKey);
    await frame(sel => { d.defaultView.detachedModelKey = $(sel); }, password(modelEditor));
    const selection = f.delayReply("team_ui_select_board", "before");
    await click("#board-trigger");
    await click('.board-option[data-board-id="settings-b"] .board-option-name');
    assert.equal(await visible("#connection-discard[open]"), true);
    await click("#connection-leave");
    await wait(() => selection.used, "B board selection held");
    assert.equal(await frame(() => d.defaultView.detachedModelKey.value), "");
    assert.equal(await modelExists(longName), false, "A list clears before B response");
    assert.equal(await visible(modelEditor), false);
    selection.release();
    await wait(() => modelExists("仅 B 项目模型"), "B workspace model load");
    assert.equal(await value(scope), "workspace");
    assert.equal(await modelExists("synthetic-credential-renamed"), false);
    await click("#board-trigger"); await click('.board-option[data-board-id="settings-a"] .board-option-name');
    await wait(() => modelExists("synthetic-credential-renamed"), "return to A for deletion");
    const deletion = `${model} [data-provider-id="remote-model"] [data-action="delete-provider"]`;
    await click(deletion); await btn(model, "cancel-delete");
    assert.equal(await modelExists("synthetic-credential-renamed"), true);
    await click(deletion); from = calls.length;
    await btn(model, "confirm-delete"); await finished("team_ui_models_delete", from, true);
    await wait(async () => !(await modelExists("synthetic-credential-renamed")), "delete confirmed");

    await click("#settings-back");
    const fromMain = f.delayReply("team_ui_select_board", "before");
    await click("#board-trigger"); await click('.board-option[data-board-id="settings-b"] .board-option-name');
    await wait(() => fromMain.used, "B board selection began outside of settings");
    await click("#settings-btn");
    assert.equal(await visible("#connection-note"), true);
    assert.equal(await visible(model), false, "settings cannot edit A while a selection from main is in flight");
    fromMain.release();
    await wait(() => modelExists("仅 B 项目模型"), "B loads after entering settings during selection");
  }

  async function exerciseRuntimePolicyPreview() {
    const previewText = () => frame(() => $("#runtime-policy-preview")?.textContent ?? "");
    const hasPreview = pattern => async () => pattern.test(await previewText());
    const policySaves = () => calls.filter(call => call.name === "team_ui_runtime_policy_save").length;
    const savesBefore = policySaves();
    await width(360); await theme("light");
    await wait(() => frame(() => d.documentElement.clientWidth === 360 && d.documentElement.dataset.theme === "light"), "360 light for policy preview");
    await click("#settings-tab-orchestration");
    await wait(() => frame(() => !$("#policy-save-btn")?.matches(":disabled")), "runtime policy loaded");
    await wait(hasPreview(/预计可追加|Estimated \d+ continuations/), "runtime policy preview rendered");
    assert.equal(await value("#policy-scope"), "global");
    assert.equal(await frame(() => $("#runtime-policy-advanced")?.open), false, "advanced policy disclosure must start collapsed");
    assert.equal(await visible("#runtime-policy-preview"), true, "preview must be visible before expanding advanced or saving");
    const initial = await frame(() => {
      const preview = $("#runtime-policy-preview"), body = $(".settings-body"), rect = preview.getBoundingClientRect(), clip = body.getBoundingClientRect();
      return { text: preview.textContent.replace(/\s+/g, " "), scrollWidth: preview.scrollWidth, clientWidth: preview.clientWidth,
        left: rect.left, right: rect.right, clipLeft: clip.left, clipRight: clip.right };
    });
    assert.match(initial.text, /编程初始 60 轮|Coding: 60 initial turns/i, "baseline preview missing programming role");
    assert.match(initial.text, /只读初始 30 轮|Read-only: 30 initial turns/i, "baseline preview missing read-only role");
    assert.match(initial.text, /预计可追加 2 次|Estimated 2 continuations/, "baseline preview missing append estimate");
    assert(initial.scrollWidth <= initial.clientWidth + 1, `policy preview overflows horizontally: ${initial.scrollWidth}/${initial.clientWidth}`);
    assert(initial.left >= initial.clipLeft - 1 && initial.right <= initial.clipRight + 1, "policy preview is clipped by the settings column at 360px");
    assert.equal(await cfg("runtime-policy.json", globalDir), null, "rendering the preview wrote runtime policy");
    assert.equal(policySaves(), savesBefore, "rendering the preview saved runtime policy");
    await f.screenshot(join(previewDir, "runtime-policy-preview-360-light.png"));
    await click("#runtime-policy-advanced > summary");
    await wait(() => frame(() => $("#runtime-policy-advanced")?.open === true), "advanced policy disclosure open");
    await set('#runtime-policy-grid input[data-policy-key="defaultMaxTurns"]', "200");
    await set('#runtime-policy-grid input[data-policy-key="readOnlyMaxTurns"]', "120");
    await wait(hasPreview(/预计可追加 0 次|Estimated 0 continuations/), "mismatched draft preview");
    const draft = await frame(() => $("#runtime-policy-preview").textContent.replace(/\s+/g, " "));
    assert.match(draft, /至少为 260|at least 260/, "draft preview must show the programming minimum cumulative cap");
    assert.match(draft, /至少为 180|at least 180/, "draft preview must show the read-only minimum cumulative cap");
    assert.equal(await value('#runtime-policy-grid input[data-policy-key="autoContinueMaxTotalTurns"]'), "120", "preview must not auto-raise the cumulative cap");
    assert.equal(await cfg("runtime-policy.json", globalDir), null, "editing the draft wrote runtime policy");
    assert.equal(policySaves(), savesBefore, "editing the draft saved runtime policy before the explicit save");
    const saveFrom = calls.length;
    await click("#policy-save-btn");
    await finished("team_ui_runtime_policy_save", saveFrom, true);
    await wait(() => calls.slice(saveFrom).some(call => call.name === "team_ui_runtime_policy_get" && call.done && call.ok), "policy reload after save");
    await wait(() => frame(() => !$("#policy-save-btn")?.matches(":disabled")), "policy save finished and unlocked");
    const persisted = await cfg("runtime-policy.json", globalDir);
    assert(persisted, "explicit save did not write runtime policy");
    assert.deepEqual(Object.keys(persisted).sort(), ["defaultMaxTurns", "readOnlyMaxTurns"], "only explicitly changed fields are persisted");
    assert.deepEqual({ defaultMaxTurns: persisted.defaultMaxTurns, readOnlyMaxTurns: persisted.readOnlyMaxTurns }, { defaultMaxTurns: 200, readOnlyMaxTurns: 120 });
    await wait(hasPreview(/至少为 260|at least 260/), "saved mismatch keeps its preview warning");
  }
}, { secrets: [modelKey, webKey, changedKey, syntheticModelKey], syntheticModelKey });

console.log("settings smoke: isolated stdio + Edge, model/web/ZIP import and delete, 360/400/760, dark/light, dirty/busy/board generations");

// WEB CASES
async function runWebFixtures(f, h) {
  const { address, frame, wait, click, set, visible, key, width, theme, calls, httpCalls, globalDir, dir } = f;
  const { btn, cfg, finished, fill, noOverflow, openSummary, password, value, enabled } = h;
  const routes = `${web} .web-settings-routes`;
  const displays = label => frame(label => Array.from(d.querySelectorAll(".web-settings-item .web-settings-name")).some(node => node.textContent.trim() === label), label);
  const routeState = () => frame(sel => { const box = $(sel); const [search, fetch] = box.querySelectorAll("select"); return { search: search.value, fetch: fetch.value, fallback: box.querySelector("input[type=checkbox]").checked }; }, routes);
  const loaded = () => wait(() => visible(routes), "web routes hydrated");
  const save = async (root, text, ok = true) => {
    const from = calls.length;
    await btn(root, text);
    return finished("team_ui_web_config_save", from, ok);
  };
  const openNew = async () => {
    await wait(() => enabled(web, "add-provider"), "web add enabled");
    await btn(web, "add-provider");
  };
  const newCustom = async (kind, id, label, endpoint) => {
    await openNew();
    await click(`${webEditor} button[data-mode=custom]`);
    await fill(webEditor, "id", id);
    await fill(webEditor, "displayName", label);
    await set(`${webEditor} select.web-settings-kind`, kind);
    await fill(webEditor, "endpoint", endpoint);
  };
  const advanced = `${webEditor} details summary`;
  const rowEdit = id => click(`${web} [data-provider-id=${JSON.stringify(id)}] [data-action="edit-provider"]`);
  const runTest = async (ok) => {
    const start = calls.length;
    await btn(webEditor, "test-draft");
    await finished("team_ui_web_config_test", start, ok);
    await wait(() => enabled(webEditor, "test-draft"), "web test leaves actions available");
  };

  await width(400); await theme("light");
  await set(scope, "global");
  await loaded();
  assert.deepEqual(await routeState(), { search: "auto", fetch: "http", fallback: false });
  assert.deepEqual(await frame(sel => Array.from($(sel).querySelectorAll("input[type=checkbox]"), input => [input.dataset.route, input.checked]), routes),
    [["fallback", false], ["allowProxyFakeIpWebFetch", true]], "match default web routes");
  assert.equal(await displays("Brave Search"), false, "unconfigured presets do not flood the list");
  await openNew();
  assert.equal(await visible(`${webEditor} textarea`), false);
  assert.equal(await frame(sel => $(sel).closest("details").open, advanced), false);
  await noOverflow("400/light/web preset");
  await f.screenshot(join(previewDir, "web-preset-400-light.png"));
  await btn(webEditor, "cancel");

  const longName = "回环搜索 · " + "UnbrokenFixtureName".repeat(5);
  await newCustom("search", "local-search", longName, `${address}/search`);
  await openSummary(advanced);
  await fill(webEditor, "method", "GET");
  await fill(webEditor, "requestTemplate", '{"term":"{{query}}","limit":"{{count}}"}');
  await fill(webEditor, "resultsPath", "data.items");
  await fill(webEditor, "titleField", "headline");
  await fill(webEditor, "urlField", "href");
  await fill(webEditor, "snippetField", "excerpt");
  await runTest(true);
  assert.deepEqual(httpCalls.findLast(c => c.pathname === "/search").query, { term: "Example Domain", limit: "1" });
  assert.equal(await cfg("web-tools.json", globalDir), null);
  await fill(webEditor, "endpoint", `${address}/broken-search`);
  await runTest(false);
  await wait(() => frame(sel => $(sel).textContent.match(/供应商返回 HTTP 500|Provider returned\s+HTTP 500/i), webEditor), "web shows the bounded HTTP diagnostic");
  await f.assertNoSecrets();
  await fill(webEditor, "endpoint", `${address}/search`);
  assert.equal((await save(webEditor, "save")).scope, "global");
  await wait(() => displays(longName), "global search row");

  await newCustom("fetch", "local-fetch", "回环抓取", `${address}/fetch`);
  await openSummary(advanced);
  await fill(webEditor, "method", "POST");
  await fill(webEditor, "requestTemplate", '{"target":"{{url}}"}');
  await fill(webEditor, "contentPath", "payload.markdown");
  await runTest(true);
  assert.deepEqual(httpCalls.findLast(c => c.pathname === "/fetch").body, { target: "https://example.com/" });
  assert.deepEqual((await cfg("web-tools.json", globalDir)).fetch, []);
  assert.equal((await save(webEditor, "save")).scope, "global");
  await wait(() => displays("回环抓取"), "global fetch row");
  await set(`${routes} select`, "local-search");
  await set(`${routes} select[data-route=fetch]`, "local-fetch");
  await set(`${routes} input[type=checkbox]`, true);
  assert.equal((await save(routes, "save-routes")).scope, "global");
  await wait(async () => (await routeState()).fallback, "saved grab fallback");
  const globalRouting = { search: "local-search", fetch: "local-fetch", fallback: true };
  assert.deepEqual((await cfg("web-tools.json", globalDir)).routes, globalRouting);
  assert.equal(await cfg("web-tools.json"), null);
  await noOverflow("400/light/web long provider");
  await width(760); await theme("dark");
  await wait(() => frame(() => d.documentElement.dataset.theme === "dark" && d.documentElement.clientWidth === 760), "760 dark");
  await noOverflow("760/dark/web long provider");
  await f.screenshot(join(previewDir, "web-routes-760-dark.png"));
  await width(360); await theme("light");
  await wait(() => frame(() => d.documentElement.dataset.theme === "light" && d.documentElement.clientWidth === 360), "360 light");
  await noOverflow("360/light/web long provider");

  await set(scope, "workspace"); await loaded();
  assert.deepEqual(await routeState(), globalRouting, "project inherits global providers and routes");
  await rowEdit("local-search");
  await fill(webEditor, "endpoint", `${address}/search-project`);
  await runTest(true);
  assert(httpCalls.some(c => c.pathname === "/search-project"));
  assert.equal((await save(webEditor, "save")).scope, "workspace");
  await wait(() => enabled(web, "add-provider"), "workspace override committed");
  assert.equal((await cfg("web-tools.json")).search[0].endpoint, `${address}/search-project`);
  assert.equal((await cfg("web-tools.json", globalDir)).search[0].endpoint, `${address}/search`);
  await set(`${routes} input[type=checkbox]`, false);
  assert.equal((await save(routes, "save-routes")).scope, "workspace");
  await wait(async () => (await routeState()).fallback === false, "project disables inherited fallback");
  assert.deepEqual((await cfg("web-tools.json")).routes, { fallback: false });
  assert.deepEqual((await cfg("web-tools.json", globalDir)).routes, globalRouting);

  await newCustom("search", "web-auth", "未配置凭据供应商", "https://settings-web.invalid/search");
  await fill(webEditor, "authType", "bearer");
  await openSummary(advanced);
  await fill(webEditor, "resultsPath", "data.items");
  assert.equal((await save(webEditor, "save")).scope, "workspace");
  await wait(() => displays("未配置凭据供应商"), "missing credential row");
  assert.match(await frame(sel => Array.from($(sel).options).find(o => o.value === "web-auth").textContent, `${routes} select`), /缺少凭据|Missing credentials?/i);
  await rowEdit("web-auth");
  await set(password(webEditor), webKey);
  await fill(webEditor, "displayName", webKey);
  await save(webEditor, "save", false);
  await wait(() => enabled(webEditor, "save"), "web failure unlocks");
  assert.equal(await value(password(webEditor)), webKey, "web save failure retains typed Key");
  await fill(webEditor, "displayName", "凭据测试供应商");
  await save(webEditor, "save");
  await wait(() => displays("凭据测试供应商"), "web masked credential provider saved");
  await rowEdit("web-auth");
  assert.equal(await value(password(webEditor)), "");
  await fill(webEditor, "displayName", "凭据保留供应商");
  await save(webEditor, "save");
  await wait(() => displays("凭据保留供应商"), "same-origin web edit saved");
  assert.equal((await cfg("web-tools.json")).search.find(provider => provider.id === "web-auth").apiKey, webKey);
  await rowEdit("web-auth");
  await set(password(webEditor), changedKey);
  await fill(webEditor, "endpoint", "https://settings-other.invalid/search");
  assert.equal(await value(password(webEditor)), "", "web origin change clears entered Key");
  await btn(webEditor, "cancel");
  if (await visible(`${web} dialog[open]`)) await btn(`${web} dialog[open]`, "confirm");
  await wait(async () => !(await visible(webEditor)), "web editor closed");
  await newCustom("search", "disabled-search", "停用供应商", `${address}/search`);
  await fill(webEditor, "enabled", false);
  await openSummary(advanced);
  await fill(webEditor, "resultsPath", "data.items");
  await save(webEditor, "save");
  await wait(() => displays("停用供应商"), "disabled provider shown");
  assert.match(await frame(sel => Array.from($(sel).options).find(o => o.value === "disabled-search").textContent, `${routes} select`), /未启用|Disabled/i);
  assert.equal((await cfg("web-tools.json")).search.find(provider => provider.id === "disabled-search").enabled, false);
  const remove = `${web} [data-provider-id="disabled-search"] [data-action="delete-provider"]`;
  await click(remove);
  assert.equal(await visible(`${web} dialog[open]`), true);
  await key("Escape");
  await wait(async () => !(await visible(`${web} dialog[open]`)), "Escape closes just the provider confirmation");
  assert.equal(await visible(web), true);
  assert.equal(await frame(selector => d.activeElement?.matches(selector), remove), true);
  await set(scope, "global"); await loaded();
  await newCustom("search", "inherited-auth", "全局合成凭据供应商", "https://settings-auth.invalid/search");
  await fill(webEditor, "authType", "bearer");
  await set(password(webEditor), webKey);
  await openSummary(advanced);
  await fill(webEditor, "resultsPath", "data.items");
  const globalFile = join(globalDir, "web-tools.json");
  const beforeGlobalKey = await readFile(globalFile, "utf8");
  assert.equal((await save(webEditor, "save", false)).scope, "global");
  assert.equal(await readFile(globalFile, "utf8"), beforeGlobalKey, "unconfirmed global binding is not persisted");
  await wait(() => enabled(webEditor, "save"), "rejected global binding leaves editor available");
  assert.equal(await value(password(webEditor)), webKey);
  await wait(() => frame(sel => $(sel).textContent.match(/受保护的全局 Web 设置文件|protected global Web settings file/i), webEditor), "protected global settings guidance");
  await btn(webEditor, "cancel");
  if (await visible(`${web} dialog[open]`)) await btn(`${web} dialog[open]`, "confirm");
  const trustedGlobal = JSON.parse(beforeGlobalKey);
  trustedGlobal.search.push({ kind: "search", id: "inherited-auth", displayName: "全局合成凭据供应商",
    endpoint: "https://settings-auth.invalid/search", method: "POST", authType: "bearer", apiKey: webKey,
    enabled: true, resultsPath: "data.items" });
  await writeFile(globalFile, JSON.stringify(trustedGlobal), { mode: 0o600 });
  await set(scope, "workspace"); await loaded();
  await set(scope, "global"); await loaded();
  await wait(() => displays("全局合成凭据供应商"), "protected global fixture loaded");
  await rowEdit("inherited-auth");
  assert.equal(await value(password(webEditor)), "", "global key remains write-only");
  await fill(webEditor, "displayName", "全局合成凭据供应商");
  assert.equal((await save(webEditor, "save")).scope, "global");
  await wait(() => displays("全局合成凭据供应商"), "global credential fixture saved");
  await set(scope, "workspace"); await loaded();
  assert.equal(await frame(sel => Boolean($(sel)), `${web} [data-provider-id="inherited-auth"] [data-action="delete-provider"]`), false);
  await rowEdit("inherited-auth");
  await fill(webEditor, "displayName", "项目不继承手填密钥");
  const beforeOverride = calls.length;
  await btn(webEditor, "save");
  const override = `${web} dialog[open]`;
  assert.match(await frame(sel => $(sel).textContent, override), /保存不会复制它|saving will not copy it/i);
  assert(!calls.slice(beforeOverride).some(call => call.name === "team_ui_web_config_save"));
  await key("Escape");
  assert.equal(await visible(webEditor), true);
  await btn(webEditor, "save");
  await btn(override, "confirm");
  await finished("team_ui_web_config_save", beforeOverride, true);
  await wait(() => displays("项目不继承手填密钥"), "explicit credential-free override");
  assert.equal((await cfg("web-tools.json")).search.find(provider => provider.id === "inherited-auth").apiKey, undefined);
  assert.equal((await cfg("web-tools.json", globalDir)).search.find(provider => provider.id === "inherited-auth").apiKey, webKey);
  // Simulate a legacy project row written by an older version. The settings UI
  // must not advertise it as missing a key, available, or eligible for fallback.
  const workspaceFile = join(dir(), "web-tools.json");
  const legacyProject = await cfg("web-tools.json");
  const legacyProvider = { kind: "fetch", id: "legacy-env", displayName: "旧项目凭据绑定",
    endpoint: "https://settings-legacy.invalid/fetch", method: "POST", authType: "bearer",
    apiKeyEnv: "SMOKE_UNAUTHORIZED_ENV", enabled: true, contentPath: "payload.markdown" };
  const repairId = "legacy-env-repair";
  legacyProject.fetch.push(legacyProvider, { ...legacyProvider, id: repairId, displayName: "待修正的旧项目凭据" });
  Object.assign(legacyProject.routes, { fetch: "legacy-env", fallback: true });
  const legacyBytes = JSON.stringify(legacyProject);
  await writeFile(workspaceFile, legacyBytes, { mode: 0o600 });
  await set(scope, "global"); await loaded();
  await set(scope, "workspace"); await loaded();
  const legacyRow = `${web} [data-provider-id="legacy-env"]`;
  await wait(() => displays("旧项目凭据绑定"), "legacy workspace row remains editable");
  assert.match(await frame(sel => $(sel).textContent, legacyRow), /受保护的全局 Web 设置文件|protected global Web settings file/i);
  assert.match(await frame(sel => $(sel).textContent, routes), /不会发送请求或回退|no requests or fallbacks will be made/i);
  assert.equal(await readFile(workspaceFile, "utf8"), legacyBytes, "opening settings does not migrate legacy rows");

  const repairRow = `${web} [data-provider-id="${repairId}"]`;
  assert.match(await frame(sel => $(sel).textContent, repairRow), /受保护的全局 Web 设置文件|protected global Web settings file/i);
  const globalBeforeRepair = await readFile(globalFile, "utf8");
  const repairedName = "已修正的本地抓取";
  await rowEdit("legacy-env-repair");
  await fill(webEditor, "displayName", repairedName);
  await fill(webEditor, "authType", "none");
  await fill(webEditor, "endpoint", `${address}/fetch`);
  const repairProbeStart = httpCalls.length;
  await runTest(true);
  assert.equal(httpCalls.slice(repairProbeStart).filter(call => call.pathname === "/fetch").length, 1);
  assert.equal(await readFile(workspaceFile, "utf8"), legacyBytes, "testing the repaired draft does not save it");
  assert.equal((await save(webEditor, "save")).scope, "workspace");
  await wait(() => displays(repairedName), "repair saved under the existing project provider ID");
  const afterRepair = await cfg("web-tools.json");
  assert.equal(afterRepair.fetch.filter(provider => provider.id === repairId).length, 1);
  const repaired = afterRepair.fetch.find(provider => provider.id === repairId);
  assert.equal(repaired.endpoint, `${address}/fetch`);
  assert.equal(repaired.authType, "none");
  assert.equal(repaired.apiKeyEnv, undefined);
  assert.deepEqual(afterRepair.fetch.find(provider => provider.id === legacyProvider.id), legacyProvider);
  assert.equal(await readFile(globalFile, "utf8"), globalBeforeRepair, "repair does not change global settings");
  await set(scope, "global"); await loaded();
  assert.equal(await displays(repairedName), false, "repair exists only in the project");
  await set(scope, "workspace"); await loaded();
  await wait(() => displays(repairedName), "repaired provider reloaded from project settings");
  assert.equal(await frame(sel => $(sel).querySelector(".web-settings-state").dataset.ready, repairRow), "true");
  assert.match(await frame(sel => $(sel).textContent, repairRow), /免鉴权|No auth required/i);
  assert.doesNotMatch(await frame(sel => $(sel).textContent, repairRow), /待全局确认|缺少 Key|Needs global confirmation|Missing key/i);

  await rowEdit("legacy-env");
  assert.equal(await visible(webEditor), true);
  await btn(webEditor, "cancel");
  await click(`${legacyRow} [data-action="delete-provider"]`);
  const beforeDelete = calls.length;
  await btn(`${web} dialog[open]`, "confirm");
  await finished("team_ui_web_config_delete", beforeDelete, true);
  await wait(async () => !(await displays("旧项目凭据绑定")), "legacy workspace row can be deleted");
  await f.assertNoSecrets();
}
