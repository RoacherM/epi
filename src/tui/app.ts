// Paco TUI v2: fullscreen grok-build layout, transcript, prompt, extension host, lifecycle.
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  getSelectListTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider, Component, Container, Terminal } from "@earendil-works/pi-tui";

import { runUserBash } from "./bash-block.js";
import {
  aggregateStatusLineStats,
  defaultStatusLine,
  headerBar,
  PromptFrame,
  type QueuedMessagesState,
  queuedMessagesBar,
  type Shortcut,
  shortcutsBar,
  splitPromptZone,
  type StatusLineFormatter,
  type StatusLineStats,
  type TurnState,
  TurnStatus,
} from "./chrome.js";
import { findBuiltin, slashCompletions } from "./builtins.js";
import type { CommandHost } from "./command-host.js";
import { errorText } from "./errors.js";
import { viewTextChip } from "./chip-view.js";
import { createExtensionUIContext, type HostSurface } from "./ext-host.js";
import { readGitBranch } from "../git-branch.js";
import { pasteUnreadableImagePath } from "./key-handlers.js";
import { installKeybindings } from "./keybindings.js";
import { createKeyActions } from "./keys.js";
import { ChipEditor, unattachedImageLabels } from "./paste-chips.js";
import { pastePreview } from "./paste-preview.js";
import { piTui } from "./pi-tui.js";
import { crossProjectRefusal, type ProjectIdentity } from "./project-guard.js";
import { imagesFor } from "./queued-messages.js";
import { configureHttp } from "./services.js";
import { showHardwareCursor } from "./settings-command.js";
import { confirmMissingSessionCwd, missingSessionCwdIssue, runResume } from "./session-commands.js";
import { Transcript } from "./transcript.js";

export interface TuiAppOptions {
  runtime: AgentSessionRuntime;
  theme: Theme;
  cwd: string;
  /** Paco's Pi state directory (~/.paco/state): keybindings.json is read from here. */
  agentDir: string;
  logDirectory: string;
  /** The project this process assembled its manifest from; used to refuse a cross-project switch. */
  projectIdentity: ProjectIdentity;
  /** Pi CLI positional messages: sent as prompts, in order, once the app
   * is up. Mirrors Pi's own interactive mode sequencing them after startup diagnostics. */
  initialMessages?: string[];
  /** Paired with `initialMessages[0]` only (file-arguments.ts's TuiInitialMessages). */
  initialImages?: ImageContent[];
  /** `--resume`: open the same session selector `/resume` uses, once, right after startup and
   * before any initial message, mirroring Pi's own `--resume` (start.ts's `startupOptionsFromPiArgs`). */
  resumeOnStart?: boolean;
  terminal?: Terminal;
}

/** Between two extension statuses on the footer's right. */
const STATUS_JOINER = " · ";

/** How long quitting waits for the runtime to dispose before exiting anyway (see disposeRuntime). */
const SHUTDOWN_TIMEOUT_MS = 3000;

// One instance per layout slot: the layout engine keys slots by component identity.
const blank = (): Component => ({ render: () => [""], invalidate() {} });

/** grok's horizontal margin: two columns on each side.
 *
 * Also forwards mouse events: pi-tui's alt-screen mouse dispatch (dispatchMouseToLayout) only
 * descends into components that implement its layout-node protocol (Stack/ScrollView); a plain
 * `{render, invalidate}` wrapper like this one is an opaque leaf, so without this, a click over
 * `editorSlot` would never reach PromptFrame's own handleMouse
 * (double-click-to-expand a chip). Every other `inset()` caller (header, footer, ...) just gets an
 * always-undefined result back from its wrapped component's absent handleMouse, harmlessly. */
function inset(component: Component, columns = 2): Component {
  return {
    // A row's OSC133 prompt-zone markers stay at column 0, where TuiAltScreen.scrollToPrompt
    // (Ctrl+Up/Down) looks for them and the layout strips them before painting.
    render: (width) => component.render(Math.max(1, width - columns * 2)).map((line) => {
      const { marker, rest } = splitPromptZone(line);
      return `${marker}${" ".repeat(columns)}${rest}`;
    }),
    invalidate: () => component.invalidate(),
    handleMouse: (event) => {
      const width = Math.max(1, event.width - columns * 2);
      const x = event.x - columns;
      if (x < 0 || x >= width) return undefined;
      return component.handleMouse?.({ ...event, x, width });
    },
  };
}

/** Item 4: a component that draws nothing once the terminal is this
 * short or shorter, freeing its row(s) for the transcript instead. Reads `terminal.rows` fresh on
 * every render, so it re-evaluates on resize for free -- nothing here caches the last size. */
function hideBelowRows(terminal: Terminal, maxRows: number, component: Component): Component {
  return {
    render: (width) => (terminal.rows <= maxRows ? [] : component.render(width)),
    invalidate: () => component.invalidate(),
    handleMouse: (event) => (terminal.rows <= maxRows ? undefined : component.handleMouse?.(event)),
  };
}

export async function runTuiApp(options: TuiAppOptions): Promise<number> {
  const { runtime, theme, cwd } = options;
  const terminal = options.terminal ?? new piTui.ProcessTerminal();
  const keybindings = installKeybindings(options.agentDir);
  const tui = new piTui.TuiAltScreen(terminal, false, options.logDirectory, {
    scrollToEndIndicator: () => theme.bg("selectedBg", theme.fg("text", " ↓ Jump to latest ")),
  });

  let session: AgentSession = runtime.session;
  const transcript = new Transcript(tui, theme, session);
  const statuses = new Map<string, string>();
  const widgets = { aboveEditor: new Map<string, Component>(), belowEditor: new Map<string, Component>() };
  let toolsExpanded = false;
  let thinkingExpanded = false;
  let turn: TurnState | undefined;
  // Between agent_start and agent_end. Pi keeps session.isStreaming true for the whole prompt run,
  // including the post-run recovery compactions and retry backoffs between one agent_end and the
  // next agent_start, so isStreaming alone can't tell whether another request is on its way.
  let inAgentLoop = false;
  let queued: QueuedMessagesState = { steering: [], followUp: [] };
  // Messages submitted while compaction is running (Pi's compactionQueuedMessages): session.prompt()
  // throws during compaction, so these are held here and sent once compaction_end fires.
  let compactionQueue: { text: string; images: ImageContent[]; mode: "steer" | "followUp" }[] = [];
  let workingMessage: string | undefined;
  let workingVisible = true;
  let branch = readGitBranch(cwd);
  // Explicit TUI session lifecycle state machine (F20).
  type AppPhase = "starting" | "idle" | "running" | "replacing" | "reloading" | "quitting";
  let phase: AppPhase = "starting";
  const currentPhase = (): AppPhase => phase;
  // Stack of dialogs/selectors occupying the editor slot (F20): concurrent calls stack cleanly
  // instead of overwriting and stranding earlier promises.
  const editorSlotStack: Array<{ id: symbol; component: Component; focus?: Component; onDismiss?: () => void }> = [];
  const hasEditorSlotDialog = (): boolean => editorSlotStack.length > 0;
  let currentHeader: Component | undefined;
  let currentFooter: Component | undefined;
  function disposeIfPossible(component: Component | undefined): void {
    if (component === undefined) return;
    const disposable = component as { dispose?: unknown };
    if (typeof disposable.dispose === "function") {
      try { (disposable as { dispose(): void }).dispose(); } catch { /* best effort */ }
    }
  }

  // ── layout (grok notes 2.2): header, transcript, turn status, prompt, shortcuts ──
  const widgetsAbove: Container = new piTui.Container();
  const editorSlot: Container = new piTui.Container();
  const widgetsBelow: Container = new piTui.Container();
  const footerSlot: Container = new piTui.Container();
  const editor = new ChipEditor(tui, {
    borderColor: (text) => theme.fg("border", text),
    selectList: getSelectListTheme(),
  }, {
    getCwd: () => session.sessionManager.getCwd(),
    getHighestImageNumber: () => transcript.highestImageNumber,
    onUnreadableImagePath: (path, rawText, error) => void pasteUnreadableImagePath(commandHost, path, rawText, error),
  });
  // The prompt frame's bottom-right label: the default formats session
  // token stats; an extension replaces it wholesale via ui.setStatusLine. The slot is app-level,
  // not per-session -- a replacement survives /new, /resume and /reload (unlike widgets/footers,
  // which an extension sets up again on session_start), and every render reads the freshly bound
  // session's numbers.
  let statusLineFormatter: StatusLineFormatter = defaultStatusLine;
  function statusLineStats(): StatusLineStats {
    const stats = session.getSessionStats();
    const context = session.getContextUsage();
    const model = session.model;
    const hasModel = model !== undefined && runtime.services.modelRuntime.getAvailableSnapshot().length > 0;
    return aggregateStatusLineStats({
      tokens: stats.tokens,
      cost: stats.cost,
      model: hasModel ? (model.name ?? model.id) : undefined,
      thinkingLevel: hasModel ? session.thinkingLevel : undefined,
      contextTokens: context?.tokens ?? undefined,
      contextWindow: context?.contextWindow,
      // The in-flight message is not in the session stats yet; adding it keeps the label moving
      // while streaming. Finished messages are folded out of `turn` at message_end (below), so
      // nothing double-counts.
      liveOutputTokens: turn === undefined ? undefined : turn.outputTokens,
      liveOutputEstimated: turn?.estimated ?? false,
    });
  }
  const prompt = new PromptFrame(theme, editor, (width) => {
    try {
      return statusLineFormatter(statusLineStats(), width) ?? "";
    } catch (error) {
      // An extension's formatter runs inside render(); it must not take the screen down with it.
      // Swap back to the built-in and say so -- render() itself stays read-only, the notice lands
      // on the next tick. A failing *default* is our own bug and stays loud (it throws).
      if (statusLineFormatter === defaultStatusLine) throw error;
      statusLineFormatter = defaultStatusLine;
      setImmediate(() => {
        transcript.notice(`Status line formatter failed and was reset to the default: ${errorText(error)}`, "error");
        tui.requestRender();
      });
      return defaultStatusLine(statusLineStats(), width) ?? "";
    }
  }, () => (text) => theme.fg(turn === undefined ? "border" : "borderAccent", text),
  // Item 4: ≤12 rows caps the editor to 1 content row, freeing the rest
  // of a very short terminal for the transcript. Above that there's no cap (PromptFrame passes the
  // editor's own content through unchanged).
  () => (terminal.rows <= 12 ? 1 : undefined));
  editorSlot.addChild(prompt);
  // Preview popup for a paste/image chip, placed right above the prompt.
  // Hidden while a dialog occupies the editor slot (e.g. /model): the chip it would describe is
  // no longer what's on screen, matching the footer's own editorSlotHasDialog gate below.
  // chipForPopup(), not chipAtCursor(): the popup still shows right after a fresh paste (spec
  // table), even though chipAtCursor() alone no longer counts that position as "on the chip"
  // (Enter must send there, like grok, not expand).
  // A click on a text chip's popup opens its full text in the inspector, where `e` edits it.
  const pastePreviewWidget = pastePreview(theme, () => (hasEditorSlotDialog() ? undefined : editor.chipForPopup()), (chip) => viewTextChip({
    tui,
    inspect: (target) => transcript.inspect(target),
    takeEditorSlot: (component) => surface.takeEditorSlot(component),
    notice: (text, tone) => transcript.notice(text, tone),
  }, editor, chip));

  const header = headerBar(theme, () => {
    const usage = session.getContextUsage();
    return {
      branch,
      cwd: session.sessionManager.getCwd(),
      contextTokens: usage?.tokens ?? undefined,
      contextWindow: usage?.contextWindow,
    };
  });
  const turnStatus = new TurnStatus(
    theme,
    () => (turn === undefined || !workingVisible ? undefined : { ...turn, activity: workingMessage ?? turn.activity }),
    () => tui.requestRender(),
  );
  const defaultFooter = shortcutsBar(theme, () => {
    const shortcuts: Shortcut[] = hasEditorSlotDialog()
      ? [{ key: "↑↓", label: "select" }, { key: "Enter", label: "confirm" }, { key: "Esc", label: "cancel" }]
      // The caret is genuinely on a text chip (not merely just past one right after pasting, per
      // chipAtCursor()'s strict span check): Enter expands it instead of submitting, and Shift+Enter
      // still adds a newline without expanding (item 7's footer style).
      : editor.chipAtCursor()?.kind === "text"
        ? [{ key: "Enter", label: "expand" }, { key: "Shift+Enter", label: "newline" }]
        // "expand": Ctrl+o opens or closes the most recent tool block
        // (option B kept the label).
        // Item 3: idle already had 4 hints, the limit, so `Ctrl+t:thinking`
        // (toggle thinking blocks) replaces `Ctrl+d:quit` -- quitting is still reachable via Ctrl+C
        // twice (app.clear's double-press, 4.7) and is the least useful of the four to lose.
        // `Shift+Tab` (app.thinking.cycle, thinking *level*) is relabeled "effort" so it doesn't
        // read as the same action as the new `Ctrl+t:thinking` (toggle thinking *blocks*).
        : turn === undefined
          ? [{ key: "Shift+Tab", label: "effort" }, { key: "Ctrl+t", label: "thinking" }, { key: "Ctrl+o", label: "expand" }, { key: "/", label: "commands" }]
          : [{ key: "Esc", label: "stop" }, { key: "Ctrl+c", label: "cancel" }, { key: "Ctrl+o", label: "expand" }, { key: "Alt+Enter", label: "steer" }];
    return { shortcuts, right: theme.fg("muted", [...statuses.values()].join(STATUS_JOINER)) };
  }, (column) => void openStatusAt(column));
  footerSlot.addChild(defaultFooter);
  /** A click on a footer status whose key names an extension command (paco:task's `tasks`) runs
   * that command, as typing `/tasks` would; Pi runs extension commands at once, even mid-turn. */
  async function openStatusAt(column: number): Promise<void> {
    let start = 0;
    for (const [key, text] of statuses) {
      const end = start + piTui.visibleWidth(text);
      if (column < start) return;
      if (column < end) {
        const known = session.extensionRunner.getRegisteredCommands().some((command) => command.invocationName === key);
        if (!known) return;
        try {
          await session.prompt(`/${key}`);
        } catch (error) {
          transcript.notice(`/${key} failed: ${errorText(error)}`, "error");
        }
        return;
      }
      start = end + STATUS_JOINER.length;
    }
  }
  const queueDisplay = queuedMessagesBar(theme, () => ({
    steering: [...queued.steering, ...compactionQueue.filter((message) => message.mode === "steer").map((message) => message.text)],
    followUp: [...queued.followUp, ...compactionQueue.filter((message) => message.mode === "followUp").map((message) => message.text)],
  }));

  const scroll = new piTui.ScrollView(inset(transcript.root), { follow: "end", primary: true, scrollbar: "auto" });
  const turnGap: Component = { render: () => (turn === undefined ? [] : [""]), invalidate() {} };
  // Item 4: the header bar and shortcuts bar (plus the blank rows that frame them) disappear at
  // ≤16 rows -- otherwise hiding just the text would keep their blank padding and save nothing.
  const short = (component: Component) => hideBelowRows(terminal, 16, component);
  tui.setLayoutRoot(new piTui.VStack([
    { component: short(blank()), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: short(inset(header)), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: short(blank()), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: turnGap, basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: inset(turnStatus), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: inset(queueDisplay), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: blank(), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: inset(widgetsAbove), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: inset(pastePreviewWidget), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: inset(editorSlot), basis: "auto", grow: 0, shrink: 1, minSize: 3 },
    { component: inset(widgetsBelow), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: short(inset(footerSlot)), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: short(blank()), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
  ]));

  function rebuildWidgets(): void {
    widgetsAbove.clear();
    widgetsBelow.clear();
    for (const component of widgets.aboveEditor.values()) widgetsAbove.addChild(component);
    for (const component of widgets.belowEditor.values()) widgetsBelow.addChild(component);
  }

  /** Activity label shown on the turn status row; the phase timer restarts when it changes. */
  function setActivity(activity: string): void {
    if (turn === undefined || turn.activity === activity) return;
    turn = { ...turn, activity, phaseStartedAt: Date.now() };
    tui.requestRender();
  }

  // ── autocomplete ──────────────────────────────────────────────────────────
  // Pi's autocompleteProviderWrappers: what extensions added with ctx.ui.addAutocompleteProvider,
  // re-applied on every rebuild and cleared with the rest of the extension UI state.
  let autocompleteWrappers: ((current: AutocompleteProvider) => AutocompleteProvider)[] = [];
  // Pi's setupAutocompleteProvider. Rebuilt in bind() (after a /new, /resume, /reload, or fork), so
  // this always reads the cwd of whichever session is bound then, not the cwd the app launched with.
  function resetAutocomplete(): void {
    let provider: AutocompleteProvider = new piTui.CombinedAutocompleteProvider(
      slashCompletions(session), session.sessionManager.getCwd(), null);
    const triggerCharacters: string[] = [];
    for (const wrap of autocompleteWrappers) {
      provider = wrap(provider);
      triggerCharacters.push(...(provider.triggerCharacters ?? []));
    }
    if (triggerCharacters.length > 0) provider.triggerCharacters = [...new Set(triggerCharacters)];
    editor.setAutocompleteProvider(provider);
  }

  // ── settings (/settings) ────────────────────────────
  /** The interface half of Pi's applyRuntimeSettings (interactive-mode.js ~1510), for the settings
   * Paco's interface honours. Runs before the first frame, so a saved value is in effect from the
   * start, not only after bind(). */
  function applyUiSettings(): void {
    const settings = session.settingsManager;
    // Not Pi's getShowHardwareCursor: that one reads PI_HARDWARE_CURSOR (settings-command.ts).
    tui.setShowHardwareCursor(showHardwareCursor(settings));
    // T3: copy on select stays on when unset; Pi's getter defaults to true.
    tui.setCopyOnSelect(settings.getFullscreenCopyOnSelect());
    tui.setWheelScrollLines(settings.getFullscreenWheelScrollLines());
    scroll.setScrollbar(settings.getFullscreenScrollbar());
    editor.setAutocompleteMaxVisible(settings.getAutocompleteMaxVisible());
    if (!settings.getShowTerminalProgress()) clearTerminalProgress();
  }

  /** Pi's applyRuntimeSettings: on every bind(), /reload, and after a /settings change. Like Pi's,
   * it leaves autocomplete alone; bind(), /reload and the skill-commands item rebuild that. */
  function applyRuntimeSettings(): void {
    applyUiSettings();
    try {
      configureHttp(session.settingsManager);
    } catch (error) {
      transcript.notice(`Could not apply the HTTP settings: ${errorText(error)}`, "error");
    }
  }

  function syncEditorSlot(): void {
    editorSlot.clear();
    const top = editorSlotStack[editorSlotStack.length - 1];
    if (top !== undefined) {
      editorSlot.addChild(top.component);
      tui.setFocus(top.focus ?? top.component);
    } else {
      editorSlot.addChild(prompt);
      tui.setFocus(editor);
    }
    tui.requestRender();
  }

  function closeAllEditorSlotDialogs(): void {
    const open = editorSlotStack.splice(0, editorSlotStack.length);
    for (const entry of open.reverse()) {
      try { entry.onDismiss?.(); } catch { /* best effort */ }
    }
    syncEditorSlot();
  }

  // ── extension host ────────────────────────────────────────────────────────
  const surface: HostSurface = {
    tui,
    theme,
    // `focus` lets a caller display a Container whose own keyboard handling lives on a child
    // (UserMessageSelectorComponent's handleInput is only on its inner getMessageList(), unlike
    // e.g. TreeSelectorComponent, which delegates internally) -- Pi's own showSelector supports
    // the same {component, focus} split (session-tree-commands.ts's /fork).
    takeEditorSlot(component, focus, onDismiss) {
      const id = Symbol("editor-slot");
      editorSlotStack.push({
        id,
        component,
        ...(focus === undefined ? {} : { focus }),
        ...(onDismiss === undefined ? {} : { onDismiss }),
      });
      syncEditorSlot();
      let restored = false;
      return () => {
        if (restored) return;
        restored = true;
        const index = editorSlotStack.findIndex((entry) => entry.id === id);
        if (index >= 0) editorSlotStack.splice(index, 1);
        syncEditorSlot();
      };
    },
    setHeader(component) {
      if (currentHeader !== component) disposeIfPossible(currentHeader);
      currentHeader = component;
      transcript.header.clear();
      if (component !== undefined) transcript.header.addChild(component);
      tui.requestRender();
    },
    setFooter(component) {
      if (currentFooter !== component) disposeIfPossible(currentFooter);
      currentFooter = component;
      footerSlot.clear();
      footerSlot.addChild(component ?? defaultFooter);
      tui.requestRender();
    },
    setWidget(key, component, placement) {
      const prevAbove = widgets.aboveEditor.get(key);
      const prevBelow = widgets.belowEditor.get(key);
      if (prevAbove !== undefined && prevAbove !== component) disposeIfPossible(prevAbove);
      if (prevBelow !== undefined && prevBelow !== component) disposeIfPossible(prevBelow);
      widgets.aboveEditor.delete(key);
      widgets.belowEditor.delete(key);
      if (component !== undefined) widgets[placement].set(key, component);
      rebuildWidgets();
      tui.requestRender();
    },
    setStatus(key, text) {
      if (text === undefined) statuses.delete(key);
      else statuses.set(key, text);
      tui.requestRender();
    },
    setStatusLine(formatter) {
      statusLineFormatter = formatter ?? defaultStatusLine;
      tui.requestRender();
    },
    setWorking(change) {
      if ("message" in change) workingMessage = change.message;
      if (change.visible !== undefined) workingVisible = change.visible;
      tui.requestRender();
    },
    setWorkingIndicator(indicator) {
      turnStatus.setIndicator(indicator);
      tui.requestRender();
    },
    setTitle: (title) => terminal.setTitle(title),
    getEditorText: () => editor.getText(),
    setEditorText: (text) => {
      editor.setText(text);
      tui.requestRender();
    },
    addAutocompleteProvider(factory) {
      autocompleteWrappers.push(factory);
      resetAutocomplete();
    },
    getToolsExpanded: () => toolsExpanded,
    setToolsExpanded(expanded) {
      toolsExpanded = expanded;
      transcript.setToolsExpanded(expanded);
      tui.requestRender();
    },
    notify: (message, tone) => transcript.notice(message, tone),
  };
  const uiContext = createExtensionUIContext(surface);
  const commandHost: CommandHost = {
    tui,
    theme,
    // A getter, not a snapshot: /trust and anything else reading commandHost.cwd must see the
    // bound session's cwd, which can change after /new, /resume, /reload, or a fork.
    get cwd() {
      return session.sessionManager.getCwd();
    },
    agentDir: options.agentDir,
    runtime,
    projectIdentity: options.projectIdentity,
    session: () => session,
    takeEditorSlot: (component, focus, onDismiss) => surface.takeEditorSlot(component, focus, onDismiss),
    notice: (text, tone) => transcript.notice(text, tone ?? "info"),
    flash: (text) => tui.flash(text),
    addBlock: (component) => transcript.addBlock(component),
    inspect: (target) => transcript.inspect(target),
    getEditorText: () => editor.getText(),
    isShowingAutocomplete: () => editor.isShowingAutocomplete(),
    setEditorText: (text) => surface.setEditorText(text),
    restoreEditorDraft: (text, images) => surface.setEditorText(editor.restoreDraftImages(text, images)),
    getExpandedEditorText: () => editor.getExpandedText(),
    getEditorImages: () => editor.getImageAttachments(),
    insertEditorText: (text) => {
      editor.insertTextAtCursor(text);
      tui.requestRender();
    },
    pasteText: (text) => {
      editor.pasteText(text);
      tui.requestRender();
    },
    insertImage: (bytes, mimeType) => {
      editor.insertImageChip(bytes, mimeType);
      tui.requestRender();
    },
    addToHistory: (text) => editor.addToHistory(text),
    submit: (text, images) => submit(text, images),
    steer: (text, images) => steer(text, images),
    restoreQueuedMessagesToEditor: () => restoreQueuedMessagesToEditor(),
    markRunStopped: () => transcript.markStopped(),
    isWorking: () => turn !== undefined,
    clearTurnStatus: () => {
      turn = undefined;
      inAgentLoop = false;
      tui.requestRender();
    },
    toggleLastToolBlock: () => {
      if (!transcript.toggleLastToolBlock()) tui.flash("No tool output to expand");
    },
    toggleThinkingExpanded: () => {
      thinkingExpanded = !thinkingExpanded;
      transcript.setThinkingExpanded(thinkingExpanded);
      // Pi says "Thinking blocks: hidden/visible" here; without it Ctrl+T looks dead whenever
      // no reply on screen has thinking content.
      tui.flash(`Thinking: ${thinkingExpanded ? "expanded" : "collapsed"}`);
      tui.requestRender();
    },
    exit: (code) => exit(code),
    reloadSession: () => reloadSession(),
    applySettings: () => {
      applyRuntimeSettings();
      tui.requestRender();
    },
    resetAutocomplete,
    // navigateTree (session-tree-commands.ts's /tree) stays on the same AgentSession instance, so
    // setRebindSession never fires for it; this is the same replay bind() does after a real switch.
    resetTranscript: () => transcript.reset(session),
  };

  // ── lifecycle ─────────────────────────────────────────────────────────────
  let resolveRun!: (code: number) => void;
  const finished = new Promise<number>((resolve) => {
    resolveRun = resolve;
  });

  function enterPhase(next: AppPhase): void {
    const previous = phase;
    phase = next;
    if ((previous === "idle" || previous === "running") && (next === "replacing" || next === "reloading" || next === "quitting")) {
      closeAllEditorSlotDialogs();
      if (next === "reloading") resetSessionRuntimeState();
    }
  }

  /** Leaves the alternate screen with the normal screen as it was. TuiAltScreen's default stop
   * re-renders the whole document onto the normal screen, which left the last frame behind after
   * every quit (dogfood D25); v1 leaves no chat in the terminal. Pi's own
   * fullscreen stop passes the same option (interactive-mode.js stopInteractiveTui). */
  let tuiStopped = false;
  function stopTui(): void {
    tuiStopped = true;
    clearTerminalProgress();
    turnStatus.stop();
    transcript.closeInspector();
    tui.stop({ preserveScreen: true });
  }

  /** Pi's terminal progress (dogfood D31): with terminal-progress on (off by default), the tab bar
   * shows OSC 9;4 progress from each turn_start/compaction_start until agent_end/compaction_end,
   * and it is cleared when the TUI stops (interactive-mode.js handleEvent and stop()). Unlike Pi,
   * clearing doesn't check the setting again, and turning the setting off mid-turn clears it at
   * once (applyUiSettings), so it can't stay on (ProcessTerminal.setProgress also re-sends it every
   * second until cleared). Also unlike Pi, nothing sets it after the TUI stopped: session events
   * keep arriving while session_shutdown handlers run, and a turn_start there would turn it back
   * on with no agent_end to follow (session.dispose drops the listeners), leaving it on after exit. */
  let terminalProgress = false;
  function showTerminalProgress(): void {
    if (tuiStopped || !session.settingsManager.getShowTerminalProgress()) return;
    terminalProgress = true;
    terminal.setProgress(true);
  }
  function clearTerminalProgress(): void {
    if (!terminalProgress) return;
    terminalProgress = false;
    terminal.setProgress(false);
  }

  /** Pi's shutdown() (interactive-mode.js ~3383): drain late key releases, stop the TUI, then
   * dispose the runtime -- session_shutdown handlers first, then the session aborts any running
   * turn, compaction or branch summary. The caller exits the process right after (host.ts), as
   * Pi's process.exit(0) does, so a request that ignores its abort can't keep it alive (D35). */
  async function exit(code = 0): Promise<void> {
    if (phase === "quitting") return;
    enterPhase("quitting");
    let exitCode = code;
    try {
      await terminal.drainInput(1000);
      stopTui();
      exitCode = await disposeRuntime(code);
    } finally {
      resolveRun(exitCode);
    }
  }

  /** runtime.dispose() awaits every extension's session_shutdown handler before the session's own
   * aborts run, so one handler that never returns would hang quitting with the TUI already gone. */
  async function disposeRuntime(code: number): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), SHUTDOWN_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([runtime.dispose().then(() => "disposed" as const), timedOut]);
      if (outcome === "timeout") {
        process.stderr.write(`paco: the session did not shut down within ${SHUTDOWN_TIMEOUT_MS / 1000}s ` +
          "(a session_shutdown handler has not returned); exiting anyway.\n");
      }
      return code;
    } catch (error) {
      process.stderr.write(`paco: shutting down the session failed: ${errorText(error)}\n`);
      return 1;
    } finally {
      clearTimeout(timer);
    }
  }

  let crashing = false;
  const onSignal = () => void exit(0);
  const onCrash = (error: unknown) => {
    if (crashing) return;
    crashing = true;
    enterPhase("quitting");
    // Leave the alternate screen before the stack trace, or the user's terminal stays wrecked.
    stopTui();
    process.stderr.write(`paco: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    // F02: give session_shutdown handlers their bounded cleanup window before exiting.
    void disposeRuntime(1).finally(() => process.exit(1));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  process.on("uncaughtException", onCrash);
  process.on("unhandledRejection", onCrash);

  // ── session-replacement guard (bugs 4, 7; F06, F20) ─────────────────────────
  // `teardownStarted` flips true only inside runtime's `beforeSessionInvalidate` hook: errors
  // thrown before teardown (e.g. unsaved session on /clone or /fork, missing cwd, missing import
  // file) leave the active session intact and must NOT call `fatal()` (F06).
  let teardownStarted = false;
  async function withSessionReplacement<T>(action: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; refused: true }> {
    if (phase !== "idle" && phase !== "running") {
      if (phase !== "quitting") {
        transcript.notice("A session transition is already in progress; try again in a moment.", "warning");
      }
      return { ok: false, refused: true };
    }
    enterPhase("replacing");
    teardownStarted = false;
    try {
      const value = await action();
      return { ok: true, value };
    } finally {
      if (currentPhase() === "replacing") enterPhase(session.isStreaming ? "running" : "idle");
    }
  }
  /** Mirrors Pi's handleFatalRuntimeError (interactive-mode.js ~1557): once a session-replacing
   * call fails after teardown started, the old session is disposed and there is nothing left to
   * continue running -- leave the alternate screen cleanly, report why, and exit. Never routes
   * through `exit()`: that calls `runtime.dispose()`, which would dispose an already-disposed
   * session. */
  function fatal(prefix: string, error: unknown): never {
    if (phase !== "quitting") {
      enterPhase("quitting");
      stopTui();
      process.stderr.write(`paco: ${prefix}: ${errorText(error)}\n`);
    }
    process.exit(1);
  }
  const originalNewSession = runtime.newSession.bind(runtime);
  const originalFork = runtime.fork.bind(runtime);
  const originalSwitchSession = runtime.switchSession.bind(runtime);
  const originalImportFromJsonl = runtime.importFromJsonl.bind(runtime);
  runtime.newSession = async (newSessionOptions) => {
    try {
      const run = await withSessionReplacement(() => originalNewSession(newSessionOptions));
      return run.ok ? run.value : { cancelled: true };
    } catch (error) {
      if (!teardownStarted) throw error;
      return fatal("Failed to create session", error);
    }
  };
  runtime.fork = async (entryId, forkOptions) => {
    try {
      const run = await withSessionReplacement(() => originalFork(entryId, forkOptions));
      return run.ok ? run.value : { cancelled: true };
    } catch (error) {
      if (!teardownStarted) throw error;
      return fatal("Failed to fork session", error);
    }
  };
  runtime.switchSession = async (sessionPath, switchOptions) => {
    try {
      const run = await withSessionReplacement(() => originalSwitchSession(sessionPath, switchOptions));
      return run.ok ? run.value : { cancelled: true };
    } catch (error) {
      // Thrown by assertSessionCwdExists before any teardown (agent-session-runtime.js): the
      // current session is untouched, so this offers a retry instead of treating it as fatal (Pi's
      // handleResumeSession, interactive-mode.js ~4658-4691).
      const issue = missingSessionCwdIssue(error);
      if (issue === undefined) {
        if (!teardownStarted) throw error;
        return fatal("Failed to switch session", error);
      }
      const selectedCwd = await confirmMissingSessionCwd(commandHost, issue);
      if (selectedCwd === undefined) return { cancelled: true };
      try {
        const retry = await withSessionReplacement(() => originalSwitchSession(sessionPath, { ...switchOptions, cwdOverride: selectedCwd }));
        return retry.ok ? retry.value : { cancelled: true };
      } catch (retryError) {
        if (!teardownStarted) throw retryError;
        return fatal("Failed to switch session", retryError);
      }
    }
  };
  runtime.importFromJsonl = async (inputPath, cwdOverride) => {
    try {
      const run = await withSessionReplacement(() => originalImportFromJsonl(inputPath, cwdOverride));
      return run.ok ? run.value : { cancelled: true };
    } catch (error) {
      if (error instanceof Error && error.name === "SessionImportFileNotFoundError") throw error;
      const issue = missingSessionCwdIssue(error);
      if (issue === undefined) {
        if (!teardownStarted) throw error;
        return fatal("Failed to import session", error);
      }
      const selectedCwd = await confirmMissingSessionCwd(commandHost, issue);
      if (selectedCwd === undefined) return { cancelled: true };
      try {
        const retry = await withSessionReplacement(() => originalImportFromJsonl(inputPath, selectedCwd));
        return retry.ok ? retry.value : { cancelled: true };
      } catch (retryError) {
        if (!teardownStarted) throw retryError;
        return fatal("Failed to import session", retryError);
      }
    }
  };

  // ── session binding (also after /new, /resume, /reload) ───────────────────
  let unsubscribe: (() => void) | undefined;

  function onEvent(event: AgentSessionEvent): void {
    const now = Date.now();
    switch (event.type) {
      case "agent_start":
        if (phase === "idle") phase = "running";
        turn = { startedAt: now, phaseStartedAt: now, activity: "Waiting for response…", outputTokens: 0, committedOutput: 0, estimated: false };
        inAgentLoop = true;
        break;
      case "turn_start":
        showTerminalProgress();
        break;
      case "agent_end":
        turn = undefined;
        inAgentLoop = false;
        workingMessage = undefined;
        clearTerminalProgress();
        break;
      case "queue_update":
        queued = { steering: event.steering, followUp: event.followUp };
        break;
      case "message_update": {
        const kind = event.assistantMessageEvent.type;
        setActivity(kind.startsWith("thinking") ? "Thinking…" : kind.startsWith("toolcall") ? "Preparing tool call…" : "Responding…");
        if (turn !== undefined && event.message.role === "assistant") {
          const reported = event.message.usage?.output ?? 0;
          // Providers often report usage only at the end; estimate from streamed text until then.
          const streamed = event.message.content.reduce((sum, part) =>
            sum + (part.type === "text" ? part.text.length : part.type === "thinking" ? part.thinking.length : 0), 0);
          turn = reported > 0
            ? { ...turn, outputTokens: reported, estimated: false }
            : { ...turn, outputTokens: Math.round(streamed / 4), estimated: true };
        }
        break;
      }
      case "message_end":
        // The session stats pick this message up right after this event returns (agent-session.js
        // persists on message_end, after notifying listeners); fold its tokens into the committed
        // count so the status line's stats.tokens.output + turn.outputTokens never counts a
        // finished message twice while the turn is still running (a tool call can take minutes).
        // Fold the *final* usage, not the last streamed estimate -- most providers only report
        // usage here, so the estimate and the real count usually differ.
        if (turn !== undefined && event.message.role === "assistant") {
          const finalOutput = event.message.usage?.output;
          turn = {
            ...turn,
            committedOutput: turn.committedOutput + (finalOutput ?? turn.outputTokens),
            outputTokens: 0,
            estimated: finalOutput === undefined ? turn.estimated : false,
          };
        }
        break;
      case "tool_execution_start":
        setActivity(`Running ${event.toolName}…`);
        break;
      case "tool_execution_end":
        setActivity("Waiting for response…");
        break;
      // Manual /compact runs with isStreaming false, so it needs its own turn-status entry (Pi
      // shows a CompactionStatusIndicator and lets Esc cancel it via a temporary onEscape override;
      // Paco's app.interrupt checks session.isCompacting instead, so the shared turn state suffices).
      case "compaction_start":
        showTerminalProgress();
        turn = turn === undefined
          ? { startedAt: now, phaseStartedAt: now, activity: "Compacting…", outputTokens: 0, committedOutput: 0, estimated: false }
          : { ...turn, activity: "Compacting…", phaseStartedAt: now };
        break;
      case "compaction_end":
        clearTerminalProgress();
        // Pi's interactive mode clears its compaction indicator here unconditionally and shows the
        // working one again on the next agent_start. Paco has one shared turn state, so: inside the
        // agent loop (a threshold compaction before the next request) the request follows; after a
        // successful overflow compaction the retry's agent_start follows; otherwise nothing does.
        if (session.isStreaming && (inAgentLoop || event.willRetry)) setActivity("Waiting for response…");
        else turn = undefined;
        // Pi flushes its compaction queue unconditionally here, whether compaction succeeded,
        // failed, or was aborted by Esc; a message typed while it ran still deserves sending.
        // Except: this same event also fires as a side effect of tearing down this very session for
        // replacement (teardownCurrent aborts any running compaction before disposing the session) --
        // flushing then would send into a session about to be disposed. bind()'s unconditional
        // `compactionQueue = []` already covers dropping it (bug 4).
        if (phase === "idle" || phase === "running") void flushCompactionQueue();
        break;
      case "auto_retry_start":
        turn = turn === undefined
          ? { startedAt: now, phaseStartedAt: now, activity: `Retrying (${event.attempt}/${event.maxAttempts})…`, outputTokens: 0, committedOutput: 0, estimated: false }
          : { ...turn, activity: `Retrying (${event.attempt}/${event.maxAttempts})…`, phaseStartedAt: now };
        break;
      case "auto_retry_end":
        // Inside the loop the retry's agent_start already replaced the Retrying… status; outside
        // it (a cancelled backoff) no request follows.
        if (!session.isStreaming || !inAgentLoop) turn = undefined;
        break;
      case "agent_settled":
        // The prompt run is over: _runAgentPrompt's finally emits this after awaiting every
        // recovery compaction and retry, so neither should still be running; if one somehow is,
        // leave its status to its own compaction_end/auto_retry_end.
        inAgentLoop = false;
        if (phase === "running") phase = "idle";
        if (!session.isCompacting && !session.isRetrying) turn = undefined;
        break;
      default:
        break;
    }
    transcript.handle(event);
  }

  async function bind(next: AgentSession): Promise<void> {
    session = next;
    // Reset per-session transient state cleanly on every bind (F20).
    turn = undefined;
    inAgentLoop = false;
    clearTerminalProgress();
    workingMessage = undefined;
    workingVisible = true;
    compactionQueue = [];
    branch = readGitBranch(session.sessionManager.getCwd());
    unsubscribe?.();
    unsubscribe = session.subscribe(onEvent);
    transcript.reset(session);
    // Pi shows startup diagnostics in the transcript, not stderr (interactive-mode.js ~817-828);
    // `runtime.diagnostics` reflects whichever session this bind() is for (AgentSessionRuntime.apply
    // runs before rebindSession fires), so this covers /new and /resume too, not just startup.
    for (const diagnostic of runtime.diagnostics) {
      transcript.notice(diagnostic.message, diagnostic.type);
    }
    queued = { steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages() };
    await session.bindExtensions({
      uiContext,
      mode: "tui",
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (actionOptions) => runtime.newSession(actionOptions),
        fork: (entryId, actionOptions) => runtime.fork(entryId, actionOptions),
        navigateTree: async (targetId, actionOptions) => {
          // Same gap as the /tree command above: session.navigateTree() never triggers
          // setRebindSession, so an extension calling this action directly needs the same replay.
          const result = await session.navigateTree(targetId, actionOptions);
          if (!result.cancelled && !result.aborted) {
            transcript.reset(session);
            tui.requestRender();
          }
          return result;
        },
        switchSession: async (sessionPath, actionOptions) => {
          // Check before the runtime tears down the current session: a
          // refused switch must leave the running session exactly as it was. crossProjectRefusal
          // can itself throw (a malformed session file); runtime.switchSession below cannot -- it's
          // wrapped (see the session-replacement guard, above) to handle MissingSessionCwdError and
          // any other failure itself (bug 7).
          let refusal: string | undefined;
          try {
            refusal = crossProjectRefusal(sessionPath, options.projectIdentity);
          } catch (error) {
            transcript.notice(`Could not switch session: ${errorText(error)}`, "error");
            return { cancelled: true };
          }
          if (refusal !== undefined) {
            transcript.notice(refusal, "warning");
            return { cancelled: true };
          }
          return runtime.switchSession(sessionPath, actionOptions);
        },
        reload: () => reloadSession(),
      },
      shutdownHandler: () => void exit(0),
      // Pi's own abortHandler (interactive-mode.js ~1437-1439): an extension calling ctx.abort()
      // must not drop whatever is queued, and must abort even when nothing was queued. Only a
      // running prompt is marked stopped: from an extension's agent_settled handler the run is
      // already over, though the footer isn't drawn yet (dogfood D37).
      abortHandler: () => {
        restoreQueuedMessagesToEditor();
        if (session.isStreaming) transcript.markStopped();
        void session.abort();
      },
      // Once quitting has stopped the TUI (a session_shutdown handler throwing), a transcript notice
      // would never be seen; Pi loses it the same way (dogfood D41).
      onError: (error) => {
        const text = `Extension error (${error.extensionPath}, ${error.event}): ${error.error}`;
        if (tuiStopped) process.stderr.write(`paco: ${text}\n`);
        else transcript.notice(text, "error");
      },
    });
    // bindExtensions re-registers extension providers, which starts an un-awaited auth refresh in Pi.
    await runtime.services.modelRuntime.refresh({ allowNetwork: false });
    // Pi's rebindCurrentSession runs applyRuntimeSettings and setupAutocompleteProvider on every rebind.
    applyRuntimeSettings();
    resetAutocomplete();
    tui.requestRender();
  }

  /** Reset transient turn/queue/progress state and all extension UI state (F20). */
  function resetSessionRuntimeState(): void {
    turn = undefined;
    inAgentLoop = false;
    clearTerminalProgress();
    workingMessage = undefined;
    workingVisible = true;
    queued = { steering: [], followUp: [] };
    compactionQueue = [];
    clearExtensionUiState();
  }

  /** Widget/header/footer/status/input-listener/overlay state an extension sets up again on
   * `session_start`; disposed and cleared before that fires so nothing stale lingers (F20). */
  function clearExtensionUiState(): void {
    uiContext.reset();
    closeAllEditorSlotDialogs();
    statuses.clear();
    for (const widget of widgets.aboveEditor.values()) disposeIfPossible(widget);
    for (const widget of widgets.belowEditor.values()) disposeIfPossible(widget);
    widgets.aboveEditor.clear();
    widgets.belowEditor.clear();
    rebuildWidgets();
    surface.setHeader(undefined);
    surface.setFooter(undefined);
    // Pi's resetExtensionUI calls setWorkingIndicator() too: the next session starts on the built-in.
    turnStatus.setIndicator(undefined);
    workingMessage = undefined;
    workingVisible = true;
    autocompleteWrappers = [];
    // Pi's resetExtensionUI order: detach the old session's wrappers from the editor now, before
    // their captured ctx goes stale, not only when bind()/reloadSession() finish.
    resetAutocomplete();
  }
  runtime.setBeforeSessionInvalidate(() => {
    teardownStarted = true;
    resetSessionRuntimeState();
  });
  runtime.setRebindSession(bind);

  // `session.reload()` keeps the same AgentSession instance (no `switchSession`/`newSession`
  // replacement), so `setBeforeSessionInvalidate`/`setRebindSession` never fire for it; Pi's own
  // handleReloadCommand does the equivalent host-side work inline, which this mirrors.
  async function reloadSession(): Promise<void> {
    if (phase !== "idle" && phase !== "running") {
      if (phase !== "quitting") {
        transcript.notice("A session transition is already in progress; try again in a moment.", "warning");
      }
      return;
    }
    enterPhase("reloading");
    try {
      // The message components already in the transcript hold markdown transformers and tool
      // renderers captured from the extension runner reload() is about to replace; rebuild them
      // against the new one, like Pi's handleReloadCommand's own beforeSessionStart callback does.
      await session.reload({ beforeSessionStart: () => transcript.reset(session) });
      // Re-registering extension providers on reload can race an un-awaited auth refresh, same as bind().
      await runtime.services.modelRuntime.refresh({ allowNetwork: false });
      keybindings.reload();
      // Pi's handleReloadCommand: applyRuntimeSettings after session.reload() re-read settings.json.
      applyRuntimeSettings();
      resetAutocomplete();
      tui.requestRender();
    } finally {
      if (currentPhase() === "reloading") enterPhase(session.isStreaming ? "running" : "idle");
    }
  }

  // ── input ─────────────────────────────────────────────────────────────────

  /** Pi's isExtensionCommand (interactive-mode.js ~3788-3795): an extension-registered slash
   * command, which runs immediately even during compaction instead of queuing. */
  function isExtensionCommandText(text: string): boolean {
    const [, command] = /^\/(\S+)/.exec(text.trim()) ?? [];
    return command !== undefined &&
      session.extensionRunner.getRegisteredCommands().some((registered) => registered.invocationName === command);
  }

  type QueuedMessage = { text: string; images: ImageContent[] };

  /** Pi's clearAllQueues (interactive-mode.js ~3729): the session's own steering/follow-up queue
   * plus app.ts's own compaction queue, combined and cleared -- with images recovered (item 6:
   * images used to be silently dropped on restore).
   *
   * compactionQueue is Paco's own array (submit()'s isCompacting branch, below) and always keeps its
   * images intact. The session's own steering/followUp queues (AgentSession's private
   * `_steeringMessages`/`_followUpMessages`, backing getSteeringMessages/getFollowUpMessages/
   * clearQueue) are typed as plain `string[]` -- Pi's own upstream restoreQueuedMessagesToEditor
   * (interactive-mode.js ~3761) has this exact same gap. The underlying Agent (session.agent,
   * pi-agent-core) exposes public `steeringMode`/`followUpMode` setters alongside
   * `peekQueuedMessages()`/`clearSteeringQueue()` -- switching both queues to "all" mode makes
   * peekQueuedMessages() return *every* message in whichever queue it reads (with real content,
   * including images), not just the first: Pi's default "one-at-a-time" mode
   * (PendingMessageQueue.peek(), pi-agent-core) only ever exposes one message, which is what made a
   * second queued message's images unrecoverable before. Clearing just the steering queue at the
   * Agent level (not AgentSession's own clearQueue(), which would also wipe the text-array
   * bookkeeping this still needs) and peeking again then returns every follow-up message the same
   * way. Modes are restored before returning; session.clearQueue() (unaffected by any of this --
   * queue mode only changes what peek() exposes, never the messages themselves) still does the
   * actual clearing and the `_steeringMessages`/`_followUpMessages` bookkeeping.
   *
   * Always peeks/clears steering first, unconditionally -- not just when
   * `session.getSteeringMessages()` is non-empty. `agent.steer(...)` (the default for an
   * extension's `sendMessage` when `deliverAs` isn't "followUp", item 3's
   * inject-custom-queue-message.mjs test) can populate the Agent's own steering queue with no
   * matching entry in `_steeringMessages`; gating on the session's own (empty, in that case) count
   * would skip clearing steering, and the one `peekQueuedMessages()` call left would then return
   * that injected steering content instead of the real follow-ups, losing them the same way item 3
   * already fixed for the position-based pairing bug. Pairing `steering` texts against the first
   * peek and `followUp` texts against the second is always correct regardless: when steering really
   * is empty, the first peek is follow-up content anyway, but it's paired against zero steering
   * texts (imagesFor on an empty array), so nothing is misattributed. */
  function clearAllQueues(): { steering: QueuedMessage[]; followUp: QueuedMessage[] } {
    const agent = session.agent;
    const savedSteeringMode = agent.steeringMode;
    const savedFollowUpMode = agent.followUpMode;
    let firstPeeked: ReturnType<typeof agent.peekQueuedMessages>;
    let secondPeeked: ReturnType<typeof agent.peekQueuedMessages>;
    agent.steeringMode = "all";
    agent.followUpMode = "all";
    try {
      // peekQueuedMessages() returns steering's own messages when non-empty, else follow-up's; after
      // clearSteeringQueue() empties it, a second call reaches follow-up's either way.
      firstPeeked = agent.peekQueuedMessages();
      agent.clearSteeringQueue();
      secondPeeked = agent.peekQueuedMessages();
    } finally {
      agent.steeringMode = savedSteeringMode;
      agent.followUpMode = savedFollowUpMode;
    }
    const { steering, followUp } = session.clearQueue();
    const steeringImages = imagesFor(steering, firstPeeked);
    const followUpImages = imagesFor(followUp, secondPeeked);
    const compactionSteering = compactionQueue.filter((message) => message.mode === "steer");
    const compactionFollowUp = compactionQueue.filter((message) => message.mode === "followUp");
    compactionQueue = [];
    return {
      steering: [
        ...steering.map((text, index) => ({ text, images: steeringImages[index] ?? [] })),
        ...compactionSteering.map(({ text, images }) => ({ text, images })),
      ],
      followUp: [
        ...followUp.map((text, index) => ({ text, images: followUpImages[index] ?? [] })),
        ...compactionFollowUp.map(({ text, images }) => ({ text, images })),
      ],
    };
  }

  /** Pi's restoreQueuedMessagesToEditor (interactive-mode.js ~3761): put any queued steering/
   * follow-up text back in the editor (ahead of whatever the user already typed), re-registering
   * any recovered images as chips (item 6) rather than dropping them. Shared by Esc, Ctrl+C, Alt+Up
   * (via CommandHost) and an extension's ctx.abort() (the abortHandler above), so a turn or
   * compaction can never be aborted with its queue silently discarded. */
  function restoreQueuedMessagesToEditor(): number {
    const { steering, followUp } = clearAllQueues();
    const queued = [...steering, ...followUp];
    if (queued.length === 0) return 0;
    const queuedText = queued.map((message) => editor.restoreDraftImages(message.text, message.images)).join("\n\n");
    const current = editor.getText();
    editor.setText([queuedText, current].filter((text) => text.trim() !== "").join("\n\n"));
    tui.requestRender();
    return queued.length;
  }

  /** Pi's flushCompactionQueue (interactive-mode.js ~3796-3866), the non-retry branch: extension
   * commands ahead of the first real prompt run immediately; the first real prompt starts a turn
   * without being awaited; anything after it steers/follows-up into that same turn instead of
   * waiting and starting a separate one. On failure, the messages go back into the compaction queue
   * (not the editor) with a notice, like Pi's restoreQueue. */
  async function flushCompactionQueue(): Promise<void> {
    if (compactionQueue.length === 0) return;
    const messages = compactionQueue;
    compactionQueue = [];
    tui.requestRender();
    const restoreQueue = (error: unknown): void => {
      session.clearQueue();
      compactionQueue = [...messages, ...compactionQueue];
      tui.requestRender();
      transcript.notice(`Failed to send queued message${messages.length > 1 ? "s" : ""}: ${errorText(error)}`, "error");
    };
    try {
      const firstPromptIndex = messages.findIndex((message) => !isExtensionCommandText(message.text));
      if (firstPromptIndex === -1) {
        for (const message of messages) await session.prompt(message.text);
        return;
      }
      const preCommands = messages.slice(0, firstPromptIndex);
      const firstPrompt = messages[firstPromptIndex]!;
      const rest = messages.slice(firstPromptIndex + 1);
      for (const message of preCommands) await session.prompt(message.text);
      const promptPromise = session
        .prompt(firstPrompt.text, {
          images: firstPrompt.images,
          ...(session.isStreaming ? { streamingBehavior: firstPrompt.mode } : {}),
        })
        .catch((error: unknown) => restoreQueue(error));
      for (const message of rest) {
        if (isExtensionCommandText(message.text)) await session.prompt(message.text);
        else if (message.mode === "followUp") await session.followUp(message.text, message.images);
        else await session.steer(message.text, message.images);
      }
      void promptPromise;
    } catch (error) {
      restoreQueue(error);
    }
  }

  async function submit(text: string, images: ImageContent[] = []): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === "" && images.length === 0) return;
    if (phase === "quitting") return;
    if (phase === "starting" || phase === "replacing" || phase === "reloading") {
      editor.setText(editor.restoreDraftImages(text, images));
      transcript.notice(
        phase === "starting"
          ? "Startup is still in progress; try again in a moment."
          : "Session transition is in progress; try again in a moment.",
      );
      return;
    }
    editor.addToHistory(text);
    editor.clearDraft();
    const [, command, commandArgs = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(trimmed) ?? [];
    const builtin = command === undefined ? undefined : findBuiltin(command);
    if (builtin !== undefined) {
      try {
        await builtin.run(commandHost, commandArgs);
      } catch (error) {
        transcript.notice(`/${command} failed: ${errorText(error)}`, "error");
      }
      return;
    }
    // Not a built-in; an extension command skips the compaction queue and the unattached-image warning below.
    const isExtensionCommand = command !== undefined &&
      session.extensionRunner.getRegisteredCommands().some((registered) => registered.invocationName === command);
    if (await runUserBash(commandHost, trimmed)) return;
    if (session.isCompacting) {
      // session.prompt() throws while compaction is running (Pi's queueCompactionMessage);
      // Paco's Enter is Pi's Alt+Enter follow-up semantics. An
      // extension command runs immediately even during compaction instead of queuing (Pi's
      // handleFollowUp/handleSubmit, interactive-mode.js ~2604-2611/~3530-3538).
      if (isExtensionCommand) {
        try {
          await session.prompt(text);
        } catch (error) {
          transcript.notice(errorText(error), "error");
        }
        return;
      }
      transcript.noteImageLabels(text);
      warnUnattachedImages(text, images);
      compactionQueue.push({ text, images, mode: "followUp" });
      transcript.notice("Queued message for after compaction.");
      tui.requestRender();
      return;
    }
    transcript.noteImageLabels(text);
    if (!isExtensionCommand) warnUnattachedImages(text, images);
    try {
      await session.prompt(text, { images, ...(session.isStreaming ? { streamingBehavior: "followUp" as const } : {}) });
    } catch (error) {
      // No model, no auth: say why and keep the text, with its images.
      transcript.notice(errorText(error), "error");
      if (editor.getText() === "") editor.setText(editor.restoreDraftImages(text, images));
    }
  }
  /** Alt+Enter while streaming: into the running turn. */
  async function steer(text: string, images: ImageContent[]): Promise<void> {
    if (phase === "quitting") return;
    if (phase === "starting" || phase === "replacing" || phase === "reloading") {
      editor.setText(editor.restoreDraftImages(text, images));
      transcript.notice(
        phase === "starting"
          ? "Startup is still in progress; try again in a moment."
          : "Session transition is in progress; try again in a moment.",
      );
      return;
    }
    editor.clearDraft();
    transcript.noteImageLabels(text);
    warnUnattachedImages(text, images);
    try {
      await session.prompt(text, { images, streamingBehavior: "steer" });
    } catch (error) {
      transcript.notice(errorText(error), "error");
      if (editor.getText() === "") editor.setText(editor.restoreDraftImages(text, images));
    }
  }
  /** A label with no image behind it (typed, or restored from history without its data) goes to
   * the model as text only; say so rather than let it pass for an attachment. */
  function warnUnattachedImages(text: string, images: readonly ImageContent[]): void {
    const labels = unattachedImageLabels(text, images).map((id) => `[Image #${id}]`);
    if (labels.length > 0) transcript.notice(`No image attached for ${labels.join(", ")}; sent as text.`, "warning");
  }
  editor.onSubmitImages = (text, images) => void submit(text, images);

  // Pi binds these on the editor itself (defaultEditor.onAction/onEscape/onCtrlD), so they only
  // fire when the editor has focus; a dialog/selector taking the editor slot (takeEditorSlot,
  // above) gets every key first otherwise, since pi-tui runs input listeners before the focused
  // component (bug: Esc/Ctrl+D/Ctrl+C/Ctrl+L would hit the app instead of the open dialog).
  const keyActions = createKeyActions();
  tui.addInputListener((data) => {
    // Clicking the prompt (e.g. a chip) focuses PromptFrame, not the editor: pi-tui keeps keyboard
    // focus on the delegating host that forwards keys (dispatchMouseEvent in pi-tui's tui.js).
    const focused = tui.getFocusedComponent();
    if (focused !== editor && focused !== prompt) return undefined;
    // Terminals speaking the kitty keyboard protocol (Ghostty, kitty, WezTerm) also send a release
    // event for every key; pi-tui drops those only after input listeners run, so without this each
    // shortcut fired twice (two image chips per Ctrl+V, toggles undoing themselves).
    if (piTui.isKeyRelease(data)) return undefined;
    const action = keyActions.find((candidate) =>
      keybindings.matches(data, candidate.id as never) && (candidate.when?.(commandHost) ?? true));
    if (action === undefined) return undefined;
    void Promise.resolve(action.run(commandHost)).catch((error: unknown) =>
      transcript.notice(errorText(error), "error"));
    tui.requestRender();
    return { consume: true };
  });

  // Only on the very first bind: /new, /resume and /reload also call bind() and must not replay it.
  // Pi's own interactive-mode.js (~855-864): sent directly through session.prompt(), not through
  // submit()'s full pipeline -- submit() clears the editor/history and runs Paco's built-ins (e.g.
  // `paco /new`), which would wipe whatever the startup gate above just put back into the editor.
  // `initialImages` (an `@image` argument) pairs with the first message only, as Pi's own
  // initialMessage/initialImages does. Not awaited before `finished`: quitting while one of them is
  // still running must not wait for its prompt to settle (a request can ignore its abort, D35).
  const sendInitialMessages = async (): Promise<void> => {
    for (const [index, message] of (options.initialMessages ?? []).entries()) {
      if (phase === "quitting") break;
      const images = index === 0 ? options.initialImages ?? [] : [];
      try {
        await session.prompt(message, images.length > 0 ? { images } : undefined);
      } catch (error) {
        transcript.notice(errorText(error), "error");
      }
    }
  };

  let startupError: unknown;
  let resumeCancelled = false;
  const startup = async (): Promise<void> => {
    await bind(session);
    if (phase === "quitting") return;
    enterPhase(session.isStreaming ? "running" : "idle");
    if (options.resumeOnStart === true) {
      // Bug 8: Pi's own --resume exits with "No session selected" when nothing is picked (main.js
      // ~327-336's selectSession/process.exit(0)); Paco used to just carry on in the fresh default
      // session bind() already set up above. Ctrl+D ("exited") already quit the app itself inside
      // runResume (host.exit(0)) -- nothing more to do here for that case.
      const outcome = await runResume(commandHost);
      if (outcome === "cancelled") {
        resumeCancelled = true;
        await exit(0);
      }
      if (currentPhase() === "quitting") return;
    }
    void sendInitialMessages();
  };

  applyUiSettings();
  tui.start();
  tui.setFocus(editor);
  // Keys are live from here on, so the user can quit while startup is still awaiting (a
  // session_start handler that never returns). Startup runs alongside `finished`, not before it,
  // so quitting returns (and host.ts exits the process) wherever startup is, as Pi's shutdown()
  // does with its own process.exit (dogfood D41).
  void startup().catch(async (error: unknown) => {
    // A step failing because quitting already disposed the session isn't a startup failure.
    if (phase === "quitting") return;
    startupError = error;
    await exit(1);
  });

  const code = await finished;
  process.off("SIGTERM", onSignal);
  process.off("SIGHUP", onSignal);
  process.off("uncaughtException", onCrash);
  process.off("unhandledRejection", onCrash);
  unsubscribe?.();
  if (startupError !== undefined) throw startupError;
  if (resumeCancelled) process.stdout.write("No session selected\n");
  return code;
}
