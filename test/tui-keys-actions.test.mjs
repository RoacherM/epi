// App key actions added on top of the M3 key table (docs/tui-design.md 4.7): Ctrl+L, Alt+Enter
// steer, Alt+Up dequeue, Ctrl+G external editor, Ctrl+V paste, and the queued-message display.
// Ctrl+Z is covered as far as it can be without a real terminal (see the bottom of this file).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const harness = fileURLToPath(new URL("./fixtures/tui-harness.mjs", import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function runApp(t, extensions, steps, { env: extraEnv = {}, inspect } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paco-tui-keys-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  mkdirSync(join(home, ".paco"), { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions }));
  const result = spawnSync(process.execPath, [harness], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PACO_HOME: join(home, ".paco"),
      PACO_OFFLINE: "1",
      PACO_TUI_HARNESS: JSON.stringify({ steps }),
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  inspect?.(home);
  return { ...parsed, text: `EXIT=${parsed.exit}\n${parsed.output}` };
}

// "Ctrl+L opens the model selector" (asserting only EXIT=0) was removed: that assertion passes
// whether or not the selector actually opened. The test below covers the same key with real
// assertions (it can only pass if the model selector, not just any dialog, is on screen).
test("Ctrl+L lists the two faux models, proving the selector (not just any dialog) opened", (t) => {
  const { marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "ctrl+l"], ["waitFor", "Enter to select"], ["mark", "opened"], ["key", "esc"], ["waitFor", "(off)"],
    ["key", "ctrl+d"],
  ]);
  assert.match(marks.opened, /model-a/);
  assert.match(marks.opened, /model-b/);
  assert.match(marks.opened, /Enter to select/);
});

test("Enter queues a follow-up while streaming; it shows in the queue display and is delivered after the turn", (t) => {
  const { text: out, marks } = runApp(t, [fixture("faux-queue.mjs")], [
    ["waitReady"], ["type", "go"], ["key", "enter"],
    ["waitFor", "FIRST-START"], ["type", "later"], ["key", "enter"],
    ["waitFor", "Follow-up: later"], ["mark", "queued"],
    turnDone("SECOND-REPLY"), ["mark", "done"],
    ["key", "ctrl+d"],
  ]);
  assert.match(out, /EXIT=0/);
  assert.match(marks.queued, /Follow-up: later/);
  assert.match(marks.done, /SECOND-REPLY/);
});

test("Alt+Enter steers a message into the running turn instead of queuing a follow-up", (t) => {
  const { text: out, marks } = runApp(t, [fixture("faux-queue.mjs")], [
    ["waitReady"], ["type", "go"], ["key", "enter"],
    ["waitFor", "FIRST-START"], ["type", "later"], ["key", "alt+enter"],
    ["waitFor", "Steering: later"], ["mark", "queued"],
    turnDone("SECOND-REPLY"), ["mark", "done"],
    ["key", "ctrl+d"],
  ]);
  assert.match(out, /EXIT=0/);
  assert.match(marks.queued, /Steering: later/);
  assert.doesNotMatch(marks.queued, /Follow-up: later/);
  assert.match(marks.done, /SECOND-REPLY/);
});

test("Alt+Enter while idle submits like plain Enter", (t) => {
  const { text: out } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["type", "hi"], ["key", "alt+enter"], ["waitFor", { regex: "PICKED=model-a[\\s\\S]*Worked for" }], ["key", "ctrl+d"],
  ]);
  assert.match(out, /EXIT=0/);
  assert.match(out, /PICKED=model-a/);
});

test("Alt+Up restores a queued follow-up to the editor", (t) => {
  const { marks, screens } = runApp(t, [fixture("faux-queue.mjs")], [
    ["waitReady"], ["type", "go"], ["key", "enter"],
    ["waitFor", "FIRST-START"], ["type", "restoreme"], ["key", "enter"],
    ["waitFor", "Follow-up: restoreme"], ["mark", "queued"],
    ["key", "alt+up"], ["waitFor", "❯ restoreme"], ["mark", "restored"],
    ["waitFor", "│ ❯ restoreme", { screen: true }], ["screen", "restored"],
    ["detach"],
  ]);
  assert.match(marks.queued, /Follow-up: restoreme/);
  // The frames drawn between the two marks: the queue line is not redrawn and "restoreme" is back in the editor.
  const afterDequeue = marks.restored.slice(marks.queued.length);
  assert.match(afterDequeue, /restoreme/);
  assert.doesNotMatch(afterDequeue, /Follow-up:/);
  // The alt screen only redraws rows that changed, so a queue bar that stays put would never show up
  // in the drawn output above; the current screen is where it has to be gone. The restore clears the
  // queue and fills the editor in one frame, so no settle wait is needed.
  const shown = screens.restored.join("\n");
  assert.doesNotMatch(shown, /Follow-up:|Alt\+Up to edit/, shown);
});

// Item 2 (pre-merge review, MUST FIX): clearAllQueues used to count how many queued messages its
// image-recovery attempt couldn't verify and show a notice whenever that was more than zero -- which
// fired on *every* Alt+Up/Esc/Ctrl+C with two or more queued messages, even when none of them had an
// image at all. clearAllQueues no longer has an "unresolved" count (switching the Agent's own
// steeringMode/followUpMode to "all" before peeking recovers every queued message's real content,
// not just the first), so two plain-text follow-ups restore with no notice.
test("Alt+Up restores two plain-text queued follow-ups with no false image notice", (t) => {
  const { marks } = runApp(t, [fixture("faux-queue.mjs")], [
    ["waitReady"], ["type", "go"], ["key", "enter"],
    ["waitFor", "FIRST-START"], ["type", "first"], ["key", "enter"],
    ["waitFor", "Follow-up: first"], ["type", "second"], ["key", "enter"],
    ["waitFor", "Follow-up: second"], ["mark", "queued"],
    ["key", "alt+up"], ["waitFor", { regex: "❯ first[\\s\\S]*second" }], ["mark", "restored"],
    ["detach"],
  ]);
  const afterDequeue = marks.restored.slice(marks.queued.length);
  assert.match(afterDequeue, /first/);
  assert.match(afterDequeue, /second/);
  assert.doesNotMatch(afterDequeue, /Couldn't check/);
  assert.doesNotMatch(afterDequeue, /Follow-up:/);
});

test("Alt+Enter steer sends the editor's expanded text, not a collapsed paste marker", (t) => {
  // pi-tui collapses a paste over 1000 chars into a "[paste #1 N chars]" marker in the editor;
  // Pi's own handleFollowUp expands it before sending, and Alt+Enter steer must do the same.
  const pasted = `PASTE-MARKER-TEST-${"z".repeat(1100)}`;
  const { marks } = runApp(t, [fixture("faux-queue.mjs")], [
    ["waitReady"], ["type", "go"], ["key", "enter"],
    ["waitFor", "FIRST-START"], ["paste", pasted], ["waitFor", "PASTE-MARKER-TEST-zzzz"], ["key", "alt+enter"],
    ["waitFor", "Steering: PASTE-MARKER-TEST-z"], ["mark", "queued"],
    ["detach"],
  ]);
  // If expansion were broken, the queue line would read the literal marker instead of this text.
  assert.match(marks.queued, /Steering: PASTE-MARKER-TEST-z{50,}/);
});

test("Alt+Up reports when there is nothing queued", (t) => {
  const { marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "alt+up"], ["waitFor", "No queued messages to restore"], ["mark", "after"], ["key", "ctrl+d"],
  ]);
  assert.match(marks.after, /No queued messages to restore/);
});

test("Ctrl+G opens $EDITOR and loads what it saved into the editor", (t) => {
  const { text: out, marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "ctrl+g"], ["waitFor", "FROM-EXTERNAL-EDITOR"], ["mark", "afterEdit"], ["key", "ctrl+c"], editorCleared,
    ["key", "ctrl+d"],
  ], { env: { EDITOR: `${process.execPath} ${fixture("fake-editor.mjs")}` } });
  assert.match(out, /EXIT=0/);
  assert.match(marks.afterEdit, /FROM-EXTERNAL-EDITOR/);
});

// Item 6 (docs/tui-design.md 4.3): $EDITOR only ever sees getExpandedEditorText(), which never
// inlines image chips (they're sent as attachments, not text) -- so an image chip in the draft was
// silently gone once $EDITOR's plain-text result replaced the editor. Not recoverable (the image
// was never handed to $EDITOR in the first place), so this is a notice, not a restore.
// The editor row drawn empty again ("❯", then only padding up to the border).
const editorCleared = ["waitFor", { regex: "❯ {2,}[│┃]" }];
// A finished turn: its reply drawn, then the idle footer back (idle-only "Ctrl+t:thinking" hint).
const turnDone = (reply) => ["waitFor", { regex: `${reply}[\\s\\S]*Ctrl\\+t:thinking` }];

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test("Ctrl+G opening $EDITOR shows a notice for an image chip it drops from the prompt", (t) => {
  const clipboardDir = mkdtempSync(join(tmpdir(), "paco-editor-image-"));
  t.after(() => rmSync(clipboardDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const clipboardFile = join(clipboardDir, "clipboard.png");
  writeFileSync(clipboardFile, ONE_PIXEL_PNG);
  const { marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "ctrl+v"], ["waitFor", "[Image #1]"], // pastes [Image #1] into the draft
    ["key", "ctrl+g"], ["waitFor", "FROM-EXTERNAL-EDITOR"], ["waitFor", "dropped 1 image"], ["mark", "afterEdit"],
    ["detach"],
  ], { env: { EDITOR: `${process.execPath} ${fixture("fake-editor.mjs")}`, PACO_TEST_CLIPBOARD_FILE: clipboardFile } });
  assert.match(marks.afterEdit, /FROM-EXTERNAL-EDITOR/);
  assert.match(marks.afterEdit, /dropped 1 image/);
});

test("Ctrl+V pastes text from the clipboard into the editor", (t) => {
  // PACO_TEST_CLIPBOARD_FILE (src/tui/clipboard.ts) swaps the real system clipboard for a plain
  // file, so this never reads the developer's actual clipboard or writes a stray image to tmpdir.
  const clipboardFile = join(mkdtempSync(join(tmpdir(), "paco-clipboard-test-")), "clipboard.txt");
  t.after(() => rmSync(clipboardFile, { force: true }));
  writeFileSync(clipboardFile, "PASTED-TEXT");
  const { text: out, marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "ctrl+v"], ["waitFor", "PASTED-TEXT"], ["mark", "afterPaste"], ["key", "ctrl+c"], editorCleared,
    ["key", "ctrl+d"],
  ], { env: { PACO_TEST_CLIPBOARD_FILE: clipboardFile } });
  assert.match(out, /EXIT=0/);
  assert.match(marks.afterPaste, /PASTED-TEXT/);
});

test("a kitty-protocol key release does not run the shortcut a second time (one chip per Ctrl+V)", (t) => {
  // Ghostty/kitty/WezTerm send press and release for each key when the kitty keyboard protocol's
  // event-type flag is on (pi-tui asks for it). Ctrl+V here is CSI 118;5u; the release adds :3.
  const clipboardDir = mkdtempSync(join(tmpdir(), "paco-kitty-release-"));
  t.after(() => rmSync(clipboardDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const clipboardFile = join(clipboardDir, "clipboard.png");
  writeFileSync(clipboardFile, ONE_PIXEL_PNG);
  const { marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["raw", "\x1b[118;5u"], ["raw", "\x1b[118;5:3u"], ["wait", 500], ["mark", "afterPaste"],
    ["key", "ctrl+c"], ["wait", 300], ["key", "ctrl+d"],
  ], { env: { PACO_TEST_CLIPBOARD_FILE: clipboardFile } });
  assert.match(marks.afterPaste, /\[Image #1\]/);
  assert.doesNotMatch(marks.afterPaste, /\[Image #2\]/);
});

test("Ctrl+V on an empty clipboard says so instead of doing nothing", (t) => {
  const clipboardFile = join(mkdtempSync(join(tmpdir(), "paco-clipboard-empty-")), "clipboard.txt");
  t.after(() => rmSync(clipboardFile, { force: true }));
  writeFileSync(clipboardFile, "");
  const { marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "ctrl+v"], ["wait", 500], ["mark", "afterPaste"], ["key", "ctrl+d"],
  ], { env: { PACO_TEST_CLIPBOARD_FILE: clipboardFile } });
  assert.match(marks.afterPaste, /Nothing to paste/);
});

test("Ctrl+T says whether thinking is now expanded or collapsed, even with no thinking on screen", (t) => {
  const { marks } = runApp(t, [fixture("faux-two-models.mjs")], [
    ["waitReady"], ["key", "ctrl+t"], ["wait", 300], ["mark", "first"],
    ["key", "ctrl+t"], ["wait", 300], ["mark", "second"], ["key", "ctrl+d"],
  ]);
  assert.match(marks.first, /Thinking: expanded/);
  assert.match(marks.second.slice(marks.first.length), /Thinking: collapsed/);
});

// Ctrl+Z (app.suspend) is not exercised through the harness: the real handler calls
// `process.kill(0, "SIGTSTP")`, which would suspend the harness's own process group (and the test
// runner, if run in the same group) with nothing to send it SIGCONT in a non-interactive test.
// Its Windows guard is covered directly against the built module instead.
test("suspendToShell refuses to suspend on Windows and says so instead of calling process.kill", async () => {
  const { suspendToShell } = await import("../dist/tui/key-handlers.js");
  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  const notices = [];
  try {
    suspendToShell({
      tui: { stop() { throw new Error("must not stop the TUI on Windows"); }, start() {}, requestRender() {} },
      notice: (text, tone) => notices.push({ text, tone }),
    });
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  }
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /not supported on Windows/);
});
