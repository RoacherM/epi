import { piTui } from "../tui/pi-tui.js";
import { PacoConfigError } from "../errors.js";
import { keyEnvName, loadWebConfig, setSourceEnabled, sourceKey, storeSourceKey, webConfigPath } from "../web/config.js";
import { hybridSearch } from "../web/search.js";
import { createSource } from "../web/sources.js";
const lastTests = new Map();
function maskKey(key) {
    return key.length <= 4 ? "••••" : `••••${key.slice(-4)}`;
}
function sourceRow(pacoHome, source) {
    const status = source.enabled ? "on" : "off";
    if (source.kind === "mcp")
        return `${source.id}  ${status} · MCP tool ${source.tool}`;
    const { key, origin } = sourceKey(pacoHome, source.kind);
    const keyText = key === undefined ? "no key" : `key ${maskKey(key)} (${origin})`;
    const test = lastTests.get(source.id);
    return `${source.id}  ${status} · ${keyText}${test === undefined ? "" : ` · ${test}`}`;
}
/** A one-line masked key input: pi-tui's Input does the editing (paste included), only its text is
 * drawn as dots. Enter submits, Esc cancels. */
class KeyInput {
    title;
    done;
    input = new piTui.Input();
    focused = false;
    constructor(title, done) {
        this.title = title;
        this.done = done;
        this.input.onSubmit = (value) => this.done(value.trim() === "" ? undefined : value.trim());
        this.input.onEscape = () => this.done(undefined);
    }
    handleInput(data) {
        this.input.focused = this.focused;
        this.input.handleInput(data);
    }
    render(width) {
        const value = this.input.getValue();
        const shown = value === "" ? "(paste the key, Enter to save, Esc to cancel)" : "•".repeat(Math.min(value.length, Math.max(1, width - 4)));
        return [piTui.truncateToWidth(` ${this.title}`, width), piTui.truncateToWidth(` > ${shown}`, width), ""];
    }
    invalidate() { }
}
async function askKey(ctx, source) {
    return ctx.ui.custom((_tui, _theme, _keybindings, done) => new KeyInput(`${source} API key (stored in web-auth.json, apart from model providers)`, done));
}
async function testSource(ctx, pacoHome, source) {
    const { key } = sourceKey(pacoHome, source);
    const created = createSource({ config: { id: source, kind: source, enabled: true }, key }, undefined);
    if (created === undefined) {
        ctx.ui.notify(`${source}: no key to test with`, "warning");
        return;
    }
    if (process.env.PI_OFFLINE !== undefined) {
        ctx.ui.notify("Paco runs offline (PACO_OFFLINE or --offline): no test search", "warning");
        return;
    }
    ctx.ui.notify(`${source}: test search…`, "info");
    const outcome = await hybridSearch({ query: "terminal coding agent" }, {}, 3, { sources: [created], signal: AbortSignal.timeout(20_000), now: Date.now() });
    const run = outcome.details.runs[0];
    const summary = run.error === undefined ? `test ok: ${run.hits} results in ${run.ms}ms` : `test failed: ${run.error}`;
    lastTests.set(source, summary);
    ctx.ui.notify(`${source}: ${summary}`, run.error === undefined ? "info" : "error");
}
async function copyModelKey(ctx, pacoHome) {
    const key = await ctx.modelRegistry.getApiKeyForProvider("deepseek").catch(() => undefined);
    if (key === undefined || key === "") {
        ctx.ui.notify("The DeepSeek model provider has no API key (/login sets one)", "warning");
        return false;
    }
    if (!store(ctx, pacoHome, "deepseek", key))
        return false;
    ctx.ui.notify("Copied the DeepSeek model's key for web search; the two are separate from now on", "info");
    return true;
}
const BACK = "← back";
/** What a source's menu offers; the returned label is handled in `sourceMenu`. */
function sourceActions(pacoHome, source) {
    const actions = [source.enabled ? "Turn off" : "Turn on"];
    if (source.kind === "mcp")
        return [...actions, BACK];
    const { key, origin } = sourceKey(pacoHome, source.kind);
    actions.push(key === undefined ? "Enter API key" : "Replace API key");
    if (source.kind === "deepseek")
        actions.push("Use the DeepSeek model's key");
    if (origin === "web-auth.json")
        actions.push("Remove stored key");
    if (key !== undefined)
        actions.push("Test");
    return [...actions, BACK];
}
async function sourceMenu(ctx, options, id) {
    for (;;) {
        const source = loadWebConfig(options.pacoHome).sources.find((candidate) => candidate.id === id);
        if (source === undefined)
            return;
        const choice = await ctx.ui.select(sourceRow(options.pacoHome, source), sourceActions(options.pacoHome, source));
        if (choice === undefined || choice === BACK)
            return;
        if (choice === "Turn off" || choice === "Turn on")
            setSourceEnabled(options.pacoHome, id, choice === "Turn on");
        else if (source.kind !== "mcp")
            await keyAction(ctx, options.pacoHome, source.kind, choice);
        options.onChange();
    }
}
/** Stores a key; a key that can't be used is refused with the reason (never the key) instead. */
function store(ctx, pacoHome, source, key) {
    try {
        storeSourceKey(pacoHome, source, key);
        return true;
    }
    catch (error) {
        if (!(error instanceof PacoConfigError))
            throw error;
        ctx.ui.notify(`Not saved: ${error.message}`, "error");
        return false;
    }
}
async function keyAction(ctx, pacoHome, source, choice) {
    if (choice === "Enter API key" || choice === "Replace API key") {
        const key = await askKey(ctx, source);
        if (key === undefined || !store(ctx, pacoHome, source, key))
            return;
        if (process.env[keyEnvName(source)])
            ctx.ui.notify(`${keyEnvName(source)} is set and wins over the stored key`, "warning");
        await testSource(ctx, pacoHome, source);
    }
    else if (choice === "Use the DeepSeek model's key") {
        if (await copyModelKey(ctx, pacoHome))
            await testSource(ctx, pacoHome, source);
    }
    else if (choice === "Remove stored key") {
        storeSourceKey(pacoHome, source, undefined);
    }
    else if (choice === "Test") {
        await testSource(ctx, pacoHome, source);
    }
}
export async function runWebPanel(ctx, options) {
    try {
        await panelLoop(ctx, options);
    }
    finally {
        // Also on a plain open-and-close: /web is how a hand edit of web.json or web-auth.json takes effect.
        options.onChange();
    }
}
async function panelLoop(command, options) {
    const ctx = command;
    for (;;) {
        const config = loadWebConfig(options.pacoHome);
        const rows = config.sources.map((source) => sourceRow(options.pacoHome, source));
        const done = "Done";
        const choice = await ctx.ui.select(`Web search sources (${webConfigPath(options.pacoHome)}): every source that is on and has a key searches`, [...rows, done]);
        if (choice === undefined || choice === done)
            return;
        const source = config.sources[rows.indexOf(choice)];
        if (source !== undefined)
            await sourceMenu(command, options, source.id);
    }
}
//# sourceMappingURL=web-panel.js.map