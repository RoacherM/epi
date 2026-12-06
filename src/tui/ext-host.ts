// ExtensionUIContext for Paco's host: all members exist. Members the v0
// layout cannot place yet report that plainly instead of silently doing nothing.
import { ExtensionInputComponent, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider, Component, TUI } from "@earendil-works/pi-tui";

import { confirmInEditorSlot, dialog, editInEditorSlot, selectInEditorSlot } from "./dialogs.js";
import type { StatusLineFormatter, WorkingIndicator } from "./chrome.js";
import { piTui } from "./pi-tui.js";

/** What the extension host may do to the screen; implemented by the app. */
export interface HostSurface {
  readonly tui: TUI;
  readonly theme: Theme;
  /** Put a component where the editor is and focus it (or `focus`, for a component whose own
   * keyboard handling lives on a child); returns a function restoring the previous slot/editor. */
  takeEditorSlot(component: Component, focus?: Component, onDismiss?: () => void): () => void;
  setHeader(component: Component | undefined): void;
  setFooter(component: Component | undefined): void;
  setWidget(key: string, component: Component | undefined, placement: "aboveEditor" | "belowEditor"): void;
  setStatus(key: string, text: string | undefined): void;
  /** Replace the prompt frame's bottom-right label formatter; undefined restores the built-in. */
  setStatusLine(formatter: StatusLineFormatter | undefined): void;
  setWorking(options: { message?: string | undefined; visible?: boolean | undefined }): void;
  /** Pi's setWorkingIndicator: replace the turn status indicator; undefined restores the built-in. */
  setWorkingIndicator(indicator: WorkingIndicator | undefined): void;
  setTitle(title: string): void;
  getEditorText(): string;
  setEditorText(text: string): void;
  /** Pi's addAutocompleteProvider: keep the wrapper and re-apply it on every autocomplete rebuild. */
  addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider): void;
  getToolsExpanded(): boolean;
  setToolsExpanded(expanded: boolean): void;
  notify(message: string, tone: "info" | "warning" | "error"): void;
}

/** Paco's addition on top of Pi's ExtensionUIContext: the prompt
 * frame's bottom-right label is a slot any extension can reformat; `setStatusLine(undefined)`
 * restores the built-in default. */
export interface PacoExtensionUIContext extends ExtensionUIContext {
  setStatusLine(format: StatusLineFormatter | undefined): void;
  /** Drop live input listeners, overlays, and custom components when a session ends or reloads (F20). */
  reset(): void;
}

function disposeComponent(component: Component | undefined): void {
  if (component === undefined) return;
  const disposable = component as { dispose?: unknown };
  if (typeof disposable.dispose === "function") {
    try { (disposable as { dispose(): void }).dispose(); } catch { /* best effort */ }
  }
}

function unsupported(surface: HostSurface, member: string): void {
  surface.notify(`An extension called ui.${member}, which Paco TUI v2 does not support yet.`, "warning");
}

export function createExtensionUIContext(surface: HostSurface): PacoExtensionUIContext {
  const inputDisposers = new Set<() => void>();
  const activeCustom = new Set<() => void>();
  const ui: PacoExtensionUIContext = {
    select: (title, options, opts) => selectInEditorSlot(surface, title, options, opts),
    confirm: (title, message, opts) => confirmInEditorSlot(surface, title, message, opts),
    input: (title, placeholder, opts) =>
      dialog<string | undefined>(surface, (done) => new ExtensionInputComponent(title, placeholder, done, () => done(undefined)), undefined, opts),
    editor: (title, prefill) => editInEditorSlot(surface, title, prefill),
    notify: (message, type) => surface.notify(message, type ?? "info"),
    onTerminalInput: (handler) => {
      const dispose = surface.tui.addInputListener(handler);
      const wrapped = () => {
        if (!inputDisposers.delete(wrapped)) return;
        dispose();
      };
      inputDisposers.add(wrapped);
      return wrapped;
    },
    setStatus: (key, text) => surface.setStatus(key, text),
    setStatusLine: (format) => surface.setStatusLine(format),
    setWorkingMessage: (message) => surface.setWorking({ message }),
    setWorkingVisible: (visible) => surface.setWorking({ visible }),
    setWorkingIndicator: (options) => surface.setWorkingIndicator(options),
    setHiddenThinkingLabel: () => unsupported(surface, "setHiddenThinkingLabel"),
    setWidget: ((key: string, content: unknown, options?: { placement?: "aboveEditor" | "belowEditor" }) => {
      const placement = options?.placement ?? "aboveEditor";
      if (content === undefined) {
        surface.setWidget(key, undefined, placement);
      } else if (Array.isArray(content)) {
        surface.setWidget(key, new piTui.Text(content.join("\n"), 1, 0), placement);
      } else {
        surface.setWidget(key, (content as (tui: TUI, theme: Theme) => Component)(surface.tui, surface.theme), placement);
      }
    }) as ExtensionUIContext["setWidget"],
    setFooter: (factory) => {
      surface.setFooter(factory === undefined ? undefined : factory(surface.tui, surface.theme, {
        getGitBranch: () => null,
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 0,
        onBranchChange: () => () => {},
      }));
    },
    setHeader: (factory) => surface.setHeader(factory === undefined ? undefined : factory(surface.tui, surface.theme)),
    setTitle: (title) => surface.setTitle(title),
    custom: (factory, options) =>
      new Promise((resolve, reject) => {
        let finished = false;
        let finish: (() => void) | undefined;
        let mounted: Component | undefined;
        const cleanup = () => {
          activeCustom.delete(forceClose);
          finish?.();
          finish = undefined;
          disposeComponent(mounted);
          mounted = undefined;
        };
        const complete = (result: unknown) => {
          if (finished) return;
          finished = true;
          cleanup();
          resolve(result as never);
        };
        const fail = (error: unknown) => {
          if (finished) return;
          finished = true;
          cleanup();
          reject(error);
        };
        const forceClose = () => complete(undefined);
        activeCustom.add(forceClose);
        let component: Component | Promise<Component>;
        try {
          component = factory(surface.tui, surface.theme, piTui.getKeybindings() as never, complete);
        } catch (error) {
          fail(error);
          return;
        }
        void Promise.resolve(component).then((resolved) => {
          // done() or reset() may run before the component is mounted; mounting it then would wedge the editor slot.
          if (finished) {
            disposeComponent(resolved);
            return;
          }
          mounted = resolved;
          if (options?.overlay) {
            const overlayOptions = typeof options.overlayOptions === "function" ? options.overlayOptions() : options.overlayOptions;
            const handle = surface.tui.showOverlay(resolved, overlayOptions);
            options.onHandle?.(handle);
            finish = () => handle.hide();
          } else {
            finish = surface.takeEditorSlot(resolved, undefined, forceClose);
          }
        }, fail);
      }),
    reset: () => {
      for (const dispose of [...inputDisposers]) dispose();
      for (const close of [...activeCustom]) close();
    },
    pasteToEditor: (text) => surface.setEditorText(surface.getEditorText() + text),
    setEditorText: (text) => surface.setEditorText(text),
    getEditorText: () => surface.getEditorText(),
    addAutocompleteProvider: (factory) => surface.addAutocompleteProvider(factory),
    setEditorComponent: (factory) => {
      if (factory !== undefined) unsupported(surface, "setEditorComponent");
    },
    getEditorComponent: () => undefined,
    get theme() {
      return surface.theme;
    },
    getAllThemes: () => [{ name: surface.theme.name ?? "paco", path: undefined }],
    getTheme: (name) => (name === surface.theme.name ? surface.theme : undefined),
    setTheme: () => ({ success: false, error: "Paco TUI v2 uses its own grok theme; switching is not supported yet." }),
    getToolsExpanded: () => surface.getToolsExpanded(),
    setToolsExpanded: (expanded) => surface.setToolsExpanded(expanded),
  };
  return ui;
}
