// /preview (src/extensions/preview.ts): the bundled file browser and viewer. Unit tests for what it
// reads from disk, and runs of the real TUI app in the harness for the overlay itself. Temp HOME
// and PACO_HOME, offline; the video case runs with an empty PATH so no real ffmpeg is used.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createPreviewInlineExtension, PREVIEW_PLAYER_CHANNEL, PREVIEW_VERSION } from "../dist/extensions/preview.js";
import { removeTempDir } from "./helpers/temp-dir.mjs";
import { clock, humanSize, kindOf, loadDoc, printable, readListing } from "../dist/extensions/preview/files.js";
import { Player, StillCache, stillJob } from "../dist/extensions/preview/media.js";
import { PlayerPane } from "../dist/extensions/preview/player-pane.js";
import { FileBrowser, Viewer } from "../dist/extensions/preview/view.js";
import { createPacoTheme } from "../dist/tui/theme.js";
import { piTui } from "../dist/tui/pi-tui.js";

const harness = fileURLToPath(new URL("./fixtures/tui-harness.mjs", import.meta.url));
const ONE_PIXEL_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq1kAAAAASUVORK5CYII=", "base64");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "paco-preview-"));
  // A fake media tool (fakeMediaTools) can still be writing a frame into it as the test ends; the
  // shared helper retries instead of racing it (ENOTEMPTY, seen on CI for 0.1.24).
  t.after(() => removeTempDir(dir));
  return dir;
}

const entryOf = (dir, name) => readListing(dir, true).entries.find((entry) => entry.name === name);

test("sizes and durations read the way the status line shows them", () => {
  assert.deepEqual([0, 1023, 1024, 1536, 5 * 1024 ** 3].map(humanSize), ["0B", "1023B", "1.0K", "1.5K", "5.0G"]);
  assert.deepEqual([0, 59.9, 61, 3600, 3725].map(clock), ["0:00", "0:59", "1:01", "1:00:00", "1:02:05"]);
  assert.deepEqual(["a.PNG", "b.mov", "c.pdf", "d.ts", "noext"].map(kindOf), ["image", "video", "quicklook", "text", "text"]);
});

test("a listing puts folders first, sorts names numerically, hides dot files unless asked, and skips broken links", (t) => {
  const dir = tempDir(t);
  for (const name of ["file10.txt", "file2.txt", ".hidden", "Zeta.md"]) writeFileSync(join(dir, name), "x");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(dir, "run.sh"), 0o755);
  symlinkSync(join(dir, "does-not-exist"), join(dir, "broken"));
  symlinkSync(join(dir, "file2.txt"), join(dir, "link"));
  assert.deepEqual(readListing(dir, false).entries.map((entry) => entry.name), ["sub", "file2.txt", "file10.txt", "link", "run.sh", "Zeta.md"]);
  assert.ok(readListing(dir, true).entries.some((entry) => entry.name === ".hidden"));
  assert.equal(entryOf(dir, "run.sh").isExec, true);
  assert.equal(entryOf(dir, "link").isLink, true);
  assert.equal(entryOf(dir, "sub").isDir, true);
  // Gone, unreadable and empty are three different answers.
  assert.deepEqual(readListing(join(dir, "nope"), true), { entries: [], problem: "not found" });
  mkdirSync(join(dir, "locked"));
  chmodSync(join(dir, "locked"), 0o000);
  try {
    assert.deepEqual(readListing(join(dir, "locked"), true), { entries: [], problem: "cannot read: permission denied" });
  } finally {
    chmodSync(join(dir, "locked"), 0o755); // before the temp folder is removed
  }
  mkdirSync(join(dir, "empty"));
  assert.deepEqual(readListing(join(dir, "empty"), true), { entries: [] });
});

test("a document is text, Markdown source, or a hex dump; escape bytes cannot reach the terminal", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "plain.txt"), "one\r\ntwo\tindented\n\x1b[31mred\x1b[0m\n");
  writeFileSync(join(dir, "notes.md"), "# Title\n\ntext\n");
  writeFileSync(join(dir, "data.bin"), Buffer.from([0, 1, 2, 65, 66, 255]));
  const plain = loadDoc(entryOf(dir, "plain.txt"));
  assert.equal(plain.kind, "text");
  assert.deepEqual(plain.lines, ["one", "two    indented", "␛[31mred␛[0m"]);
  assert.equal(plain.markdown, undefined);
  assert.equal(loadDoc(entryOf(dir, "notes.md")).markdown, "# Title\n\ntext\n");
  const hex = loadDoc(entryOf(dir, "data.bin"));
  assert.equal(hex.kind, "hex");
  assert.equal(hex.lines[0], `00000000  00 01 02 41 42 ff${" ".repeat(32)}...AB.`);
  // A changed file is read again, not served from the cache.
  writeFileSync(join(dir, "plain.txt"), "changed\n");
  const changed = { ...entryOf(dir, "plain.txt"), mtime: new Date(Date.now() + 5000) };
  assert.deepEqual(loadDoc(changed).lines, ["changed"]);
});

function runApp(t, steps, { env = {}, files = {}, setup, rows, extensions } = {}) {
  const root = tempDir(t);
  const home = join(root, "home");
  mkdirSync(join(home, ".paco"), { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, ...(extensions === undefined ? {} : { extensions }) }));
  const project = join(root, "project");
  mkdirSync(join(project, "docs"), { recursive: true });
  writeFileSync(join(project, "alpha.txt"), "first line\nsecond line\n");
  writeFileSync(join(project, "docs", "guide.md"), "# Guide heading\n\n- bullet one\n");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content);
  setup?.(project);
  const result = spawnSync(process.execPath, [harness], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1", PACO_TUI_HARNESS: JSON.stringify({ steps, ...(rows === undefined ? {} : { rows }) }), ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const open = (args = "") => [["waitReady"], ["type", `/preview${args}`], ["key", "enter"]];
const close = [["key", "esc"], ["waitGone", " preview "], ["key", "ctrl+d"]];
const shown = (screen) => screen.join("\n");

test("/preview opens the three-pane browser on the working directory, and Esc closes it", (t) => {
  const { screens, exit } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }], ["screen", "browser"],
    ["type", "j"], ["waitFor", { regex: "first line" }, { screen: true }], ["screen", "onFile"],
    ...close,
  ]);
  const browser = shown(screens.browser);
  assert.match(browser, / preview /);
  // Folders first; the folder under the cursor is previewed as its listing.
  assert.match(browser, /▸ docs\/[\s\S]*· alpha\.txt/);
  assert.match(browser, /guide\.md/);
  assert.match(browser, /enter view · i insert · space mark/);
  // The file under the cursor is previewed with line numbers.
  assert.match(shown(screens.onFile), /1 first line[\s\S]*2 second line/);
  assert.equal(exit, 0);
});

test("Enter opens the viewer, q goes back to the browser, and i puts @path into the editor", (t) => {
  const { screens, exit } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }],
    ["type", "j"], ["key", "enter"], ["waitFor", "q back", { screen: true }], ["screen", "viewer"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ["screen", "back"],
    ["type", "i"], ["waitGone", " preview "], ["waitFor", { regex: "❯ @alpha\\.txt" }, { screen: true }], ["screen", "inserted"],
    ["detach"],
  ]);
  assert.match(shown(screens.viewer), /alpha\.txt 2 lines · 23B/);
  assert.match(shown(screens.viewer), /1 first line/);
  assert.match(shown(screens.back), /▸ docs\//);
  assert.match(shown(screens.inserted), /❯ @alpha\.txt /);
  assert.equal(exit, "detached");
});

test("/preview <file> opens that file at once; Markdown is rendered and r shows the source", (t) => {
  const { screens } = runApp(t, [
    ...open(" docs/guide.md"), ["waitFor", "r raw", { screen: true }], ["screen", "rendered"],
    ["type", "r"], ["waitFor", "r render", { screen: true }], ["screen", "raw"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ["screen", "browser"],
    ...close,
  ]);
  assert.match(shown(screens.rendered), /guide\.md markdown/);
  assert.match(shown(screens.rendered), /Guide heading/);
  assert.doesNotMatch(shown(screens.rendered), /# Guide heading/);
  assert.match(shown(screens.raw), /1 # Guide heading/);
  // Closing the viewer leaves the browser in the file's folder, on the file.
  assert.match(shown(screens.browser), /docs[\s\S]*guide\.md/);
});

test("/preview on a path that does not exist says so and opens nothing", (t) => {
  const { screens } = runApp(t, [
    ...open(" nope/missing.txt"), ["waitFor", "does not exist", { screen: true }], ["screen", "error"], ["key", "ctrl+d"],
  ]);
  // The temp path is long, so the notice wraps: compare without the line breaks.
  assert.match(shown(screens.error).replace(/\s+/g, ""), /\/preview:.*nope\/missing\.txtdoesnotexist/);
  assert.doesNotMatch(shown(screens.error), / preview /);
});

test("the file viewer searches with / and n, goes to a line with :, and says when there is no match", (t) => {
  // No digits in the text, so "/45" can only match the line-number column, which it must not.
  const long = Array.from({ length: 80 }, (_, index) => (index === 59 ? "the needle is here" : "filler")).join("\n");
  const firstBodyRow = (screen) => screen.find((row) => /^│\s*\d+ /.test(row)) ?? "";
  const { screens } = runApp(t, [
    ...open(" long.txt"), ["waitFor", "80 lines", { screen: true }],
    ["type", "/"], ["type", "needle"], ["key", "enter"], ["waitFor", "60 the needle", { screen: true }], ["screen", "found"],
    ["type", "gg"], ["type", ":"], ["type", "40"], ["key", "enter"], ["waitFor", { regex: "│40 filler" }, { screen: true }], ["screen", "line40"],
    ["type", "/"], ["type", "absent"], ["key", "enter"], ["waitFor", "not found: absent", { screen: true }],
    ["type", "/"], ["type", "45"], ["key", "enter"], ["waitFor", "not found: 45", { screen: true }],
    ["detach"],
  ], { files: { "long.txt": `${long}\n` }, rows: 20 });
  assert.match(firstBodyRow(screens.found), /60 the needle is here/);
  assert.match(firstBodyRow(screens.line40), /40 filler/);

});

// docs/tui-buffer-overlay-design.md §7.5: the shared motion keys. A single `g` no longer jumps; `gg`
// does, `NG` goes to line N, and `5j` moves five lines.
test("the file viewer takes Vim motions: NG, 5j, gg, and a lone g does nothing", (t) => {
  const long = Array.from({ length: 80 }, () => "filler").join("\n");
  const firstBodyRow = (screen) => screen.find((row) => /^│\s*\d+ /.test(row)) ?? "";
  const { screens } = runApp(t, [
    ...open(" long.txt"), ["waitFor", "80 lines", { screen: true }],
    ["type", "40G"], ["waitFor", { regex: "│40 filler" }, { screen: true }], ["screen", "line40"],
    ["type", "5j"], ["waitFor", { regex: "│45 filler" }, { screen: true }], ["screen", "down5"],
    ["type", "g"], ["wait", 200], ["screen", "loneG"],
    ["type", "g"], ["waitFor", { regex: "│ 1 filler" }, { screen: true }], ["screen", "top"],
    ["detach"],
  ], { files: { "long.txt": `${long}\n` }, rows: 20 });
  assert.match(firstBodyRow(screens.line40), /40 filler/);
  assert.match(firstBodyRow(screens.down5), /45 filler/);
  assert.match(firstBodyRow(screens.loneG), /45 filler/, "one g waits for the second");
  assert.match(firstBodyRow(screens.top), / 1 filler/);
});

// Review (gemini-4-argon) P2: a key that only starts a count or `g` clears the old message; that
// change must be drawn, not left on screen until the next key.
test("the file list redraws when a count or g clears its message", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paco-preview-redraw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  let renders = 0;
  const tui = { requestRender: () => { renders += 1; }, terminal: { rows: 30, columns: 100 } };
  const browser = new FileBrowser(tui, createPacoTheme("dark"), dir, () => {});
  for (const key of [".", "g", "1"]) {
    const before = renders;
    browser.handleInput(key);
    assert.ok(renders > before, `no redraw after ${JSON.stringify(key)}`);
  }
});

test("a filter narrows the listing, and marked files are inserted together", (t) => {
  const { screens } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }],
    ["type", "/"], ["type", "bet"], ["waitFor", "/bet", { screen: true }], ["screen", "filtered"],
    ["key", "enter"], ["type", " "], ["key", "esc"], ["waitFor", "1 marked", { screen: true }],
    ["type", "j"], ["type", " "], ["waitFor", "2 marked", { screen: true }],
    ["type", "i"], ["waitGone", " preview "], ["waitFor", { regex: "❯ @" }, { screen: true }], ["screen", "inserted"],
    ["detach"],
  ], { files: { "beta.txt": "b\n" } });
  assert.match(shown(screens.filtered), /beta\.txt/);
  assert.doesNotMatch(shown(screens.filtered), /· alpha\.txt/);
  assert.match(shown(screens.inserted), /❯ @beta\.txt @alpha\.txt /);
});

test("an image without terminal graphics shows a text placeholder, and a video without ffmpeg says what is missing", (t) => {
  const emptyPath = tempDir(t);
  const { screens } = runApp(t, [
    ...open(" pixel.png"), ["waitFor", "i insert · q back", { screen: true }], ["screen", "image"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ["key", "esc"], ["waitGone", " preview "],
    ["type", "/preview clip.mp4"], ["key", "enter"], ["waitFor", "space play/pause", { screen: true }], ["waitFor", "ffmpeg not found", { screen: true }], ["screen", "video"],
    // Esc leaves the viewer for the browser; a second one closes the overlay.
    ["key", "esc"], ["waitFor", "space mark", { screen: true }], ...close,
  ], { env: { PATH: emptyPath }, files: { "pixel.png": ONE_PIXEL_PNG, "clip.mp4": "not really a video" } });
  assert.match(shown(screens.image), /pixel\.png 68B/);
  assert.match(shown(screens.image), /\[Image: /, "no placeholder where the picture would be");
  assert.match(shown(screens.video), /ffmpeg not found: install ffmpeg to view video/);
});

// Every extension, built-in or not: two may not register the same command (src/tui/services.ts).
test("an extension that also registers /preview stops startup with an error naming both", (t) => {
  const root = tempDir(t);
  const home = join(root, "home");
  mkdirSync(join(home, ".paco"), { recursive: true });
  const other = join(root, "my-preview.mjs");
  writeFileSync(other, 'export default function (pi) { pi.registerCommand("preview", { description: "mine", handler: async () => {} }); }\n');
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [other] }));
  const result = spawnSync(process.execPath, [harness], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1", PACO_TUI_HARNESS: JSON.stringify({ steps: [["waitReady"]] }) },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(result.status, 0, result.stdout);
  // The path as the extension loader resolved it (on macOS /var is /private/var).
  assert.match(result.stderr, /The command "\/preview" is registered by more than one extension: \S*my-preview\.mjs, <inline:paco:preview>\./);
  assert.doesNotMatch(result.stderr, /Or turn paco:preview off/, "paco:preview cannot be turned off; the error must not say it can");
});

test("the extension has its own version, apart from Paco's", () => {
  assert.match(PREVIEW_VERSION, /^\d+\.\d+\.\d+$/);
});

test("control characters are taken out of anything drawn: ESC shows as a mark, C1 and bidi controls go", () => {
  assert.equal(printable("a\x1b[2Jb\x9b2Jc\u202edoc.exe\nx\ttab"), "a␛[2Jb2Jcdoc.exex\ttab");
});

// A file name is data: opening a folder (a cloned repo, an unpacked archive) must not let a name
// clear the screen or reach the clipboard through OSC 52.
test("file names with escape sequences or line breaks are drawn as text, never sent to the terminal", (t) => {
  const { screens, marks } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }], ["screen", "browser"], ["rawMark", "raw"],
    ...close,
  ], { setup(project) {
    writeFileSync(join(project, "a\x1b[2Jcleared.txt"), "x");
    writeFileSync(join(project, "b\x1b]52;c;aGk=\x07clip.txt"), "x");
    writeFileSync(join(project, "c\nnewline.txt"), "x");
  } });
  const browser = shown(screens.browser);
  assert.match(browser, /a␛\[2Jcleared\.txt/);
  assert.match(browser, /b␛\]52;c;aGk=clip\.txt/);
  assert.match(browser, /cnewline\.txt/);
  assert.match(browser, /alpha\.txt/, "the listing was cleared off the screen");
  assert.ok(!marks.raw.includes("\x1b]52;c;aGk="), "an OSC 52 sequence from a file name reached the terminal");
});

test("a named pipe in the listing is not opened: the app stays responsive", (t) => {
  const { screens, exit } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }],
    ["type", "G"], ["waitFor", "not a regular file", { screen: true }], ["screen", "onPipe"],
    ["key", "enter"], ["waitFor", "q back", { screen: true }], ["screen", "viewer"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ...close,
  ], { setup: (project) => execFileSync("mkfifo", [join(project, "zz-pipe")]) });
  assert.match(shown(screens.onPipe), /zz-pipe/);
  assert.match(shown(screens.viewer), /not a regular file/);
  assert.equal(exit, 0);
});

test("/preview <hidden file> opens that file, not the first entry of its folder", (t) => {
  const { screens } = runApp(t, [
    ...open(" .env.example"), ["waitFor", "q back", { screen: true }], ["screen", "viewer"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ["screen", "browser"], ...close,
  ], { files: { ".env.example": "HIDDEN_CONTENT=1\n" } });
  assert.match(shown(screens.viewer), /\.env\.example/);
  assert.match(shown(screens.viewer), /HIDDEN_CONTENT=1/);
  assert.match(shown(screens.browser), /\.env\.example/, "hidden files are not shown after opening one");
});

test("an image that is gone is reported as such, not as a missing ffmpeg", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "gone.png"), ONE_PIXEL_PNG);
  const entry = entryOf(dir, "gone.png");
  rmSync(join(dir, "gone.png"));
  await assert.rejects(stillJob(entry)(), (error) => {
    assert.match(error.message, /ENOENT/);
    assert.doesNotMatch(error.message, /ffmpeg/);
    return true;
  });
});

// The usual reason to look at a file: the agent just changed it.
test("a file rewritten while it is shown is shown with its new content", (t) => {
  let project;
  const { screens } = runApp(t, [
    ...open(" alpha.txt"), ["waitFor", "first line", { screen: true }],
    ["writeFile", { path: "alpha.txt", content: "REWRITTEN BY THE AGENT\nand a third line\nmore\n" }],
    ["type", "j"], ["waitFor", "REWRITTEN BY THE AGENT", { screen: true }], ["screen", "viewer"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ["screen", "browser"], ...close,
  ], { setup: (dir) => { project = dir; } });
  assert.match(shown(screens.viewer), /alpha\.txt 3 lines/);
  assert.doesNotMatch(shown(screens.viewer), /first line/);
  assert.match(shown(screens.browser), /REWRITTEN BY THE AGENT/);
  assert.ok(project);
});

test("a file that is deleted while it is shown says it is not found, and leaves the listing", (t) => {
  const { screens } = runApp(t, [
    ...open(" alpha.txt"), ["waitFor", "first line", { screen: true }],
    ["rm", "alpha.txt"], ["type", "j"], ["waitFor", "alpha.txt not found", { screen: true }], ["screen", "file"],
    ["type", "q"], ["waitFor", "space mark", { screen: true }], ["screen", "browser"],
    ...close,
  ]);
  assert.match(shown(screens.file), /alpha\.txt not found/);
  assert.match(shown(screens.file), /q back/);
  assert.doesNotMatch(shown(screens.browser), /alpha\.txt/);
});

test("the folder being browsed is deleted: it says not found instead of (empty)", (t) => {
  const { screens } = runApp(t, [
    ...open(" docs"), ["waitFor", "guide.md", { screen: true }],
    ["rm", "docs"], ["type", "j"], ["waitFor", "docs not found", { screen: true }], ["screen", "gone"],
    ...close,
  ]);
  assert.match(shown(screens.gone), /docs not found/);
  assert.doesNotMatch(shown(screens.gone), /\(empty\)/);
});

test("an unreadable parent folder says so in its pane instead of (empty)", (t) => {
  let locked;
  try {
    const { screens } = runApp(t, [
      ...open(" locked/inner"), ["waitFor", "visible.txt", { screen: true }], ["screen", "browser"], ...close,
    ], { setup: (project) => {
      locked = join(project, "locked");
      mkdirSync(join(locked, "inner"), { recursive: true });
      writeFileSync(join(locked, "inner", "visible.txt"), "x");
      chmodSync(locked, 0o100); // can pass through it, cannot list it
    } });
    // The parent pane is narrow: the reason is cut, but it is there instead of "(empty)".
    assert.match(shown(screens.browser), /│ locked cannot rea/);
    assert.doesNotMatch(shown(screens.browser), /\(empty\)/);
  } finally {
    if (locked) chmodSync(locked, 0o755); // before the temp folder is removed
  }
});


test("a name with a line break is not inserted; the others are, and the left-out one is named", (t) => {
  const { screens } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }],
    ["type", "j"], ["type", " "], ["type", "G"], ["type", " "], ["waitFor", "2 marked", { screen: true }],
    ["type", "i"], ["waitGone", " preview "], ["waitFor", "cannot be inserted", { screen: true }], ["screen", "after"],
    ["detach"],
  ], { setup: (project) => writeFileSync(join(project, "zz\nbroken.txt"), "x") });
  const after = shown(screens.after).replace(/\s+/g, " ");
  assert.match(after, /❯ @alpha\.txt /);
  assert.match(after, /"zz\\nbroken\.txt": a line break in the name, so it cannot be inserted as a reference/);
});

test("i quotes a path with spaces the way file completion does", (t) => {
  const { screens } = runApp(t, [
    ...open(), ["waitFor", "two words.txt", { screen: true }],
    ["type", "G"], ["type", "i"], ["waitGone", " preview "], ["waitFor", { regex: "❯ @" }, { screen: true }], ["screen", "inserted"],
    ["detach"],
  ], { files: { "two words.txt": "x\n" } });
  assert.match(shown(screens.inserted), /❯ @"two words\.txt" /);
});

test("the overlay fits a 10-row terminal with its bottom border", (t) => {
  const { screens } = runApp(t, [
    ...open(), ["waitFor", "alpha.txt", { screen: true }], ["screen", "browser"], ...close,
  ], { rows: 10 });
  assert.match(shown(screens.browser), /╰─+╯/);
});

// Stand-ins for ffmpeg and ffplay on PATH. A freshly written executable can take a second to start
// the first time (macOS checks new executables), so the tests below wait for playback to get going
// and then compare positions, instead of assuming how soon the first frame arrives. The video call writes PNG frames as fast as the pipe
// takes them (a real decode is faster than playback too). ffplay starts its "sound" 300 ms late and
// then reports its clock on stderr the way the real one does with -stats; with `stats: false` it
// stays silent, like a file without an audio stream that it still keeps open. Each process records
// its pid so the test can see what is still running.
function fakeMediaTools(t, { ffplay = true, stats = true } = {}) {
  const bin = tempDir(t);
  const pids = join(bin, "pids");
  const script = `#!${process.execPath}
if (process.argv.includes("--warm-up")) process.exit(0);
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
fs.appendFileSync(${JSON.stringify(join(bin, "calls"))}, JSON.stringify([require("node:path").basename(process.argv[1]), ...process.argv.slice(2)]) + "\\n");
// A frame the size of a real one (PNG signature, one 150 KB chunk, IEND), so that pipe chunks cut
// frames in the middle the way they do with real video.
const chunk = (type, size) => Buffer.concat([Buffer.from([size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255]), Buffer.from(type), Buffer.alloc(size + 4)]);
const frame = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("frAm", 150000), chunk("IEND", 0)]);
if (process.argv[1].endsWith("ffmpeg") && !process.argv.includes("-vn")) {
  let sent = 0;
  const pump = () => { while (sent < 600) { sent += 1; if (!process.stdout.write(frame)) return process.stdout.once("drain", pump); } };
  pump();
} else if (process.argv[1].endsWith("ffplay") && ${stats}) {
  process.stderr.write("    nan M-A:    nan fd=   0 aq=    0KB vq=    0KB sq=    0B \\r");
  setTimeout(() => {
    const zero = Date.now();
    setInterval(() => process.stderr.write(("   " + ((Date.now() - zero) / 1000).toFixed(2)) + " M-A:  0.000 fd=   0 aq=    9KB vq=    0KB sq=    0B \\r"), 30);
  }, 300);
} else setInterval(() => {}, 1000);
`;
  for (const name of ffplay ? ["ffmpeg", "ffplay"] : ["ffmpeg"]) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
    // The first run of a new executable can take over a second (macOS checks it); do that here,
    // not in the middle of a timing check.
    execFileSync(join(bin, name), ["--warm-up"]);
  }
  const previous = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = previous; });
  return () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(condition, what) {
  for (let waited = 0; !condition(); waited += 20) {
    assert.ok(waited < 10_000, `timed out waiting for ${what}`);
    await sleep(20);
  }
}

// The picture follows the sound: it waits for ffplay's clock to start, advances at the clip's own
// speed, and after the process was busy it is back with the sound at once (late frames are dropped
// instead of being played afterwards).
test("the player follows the sound's clock, catches up after a stall, holds while paused, and leaves no process behind", async (t) => {
  const pidsOf = fakeMediaTools(t);
  let frames = 0;
  const player = new Player("clip.mp4", 80, 24, false, () => { frames += 1; }, { fps: 30 });
  t.after(() => player.stop());
  const started = Date.now();
  const elapsed = () => (Date.now() - started) / 1000;
  player.play(0);
  await until(() => player.position > 0.2, "playback to get going");
  // The sound started 300 ms (plus process start) after play(): the picture is that far behind the
  // wall clock, not ahead of the sound.
  const lag = elapsed() - player.position;
  assert.ok(lag > 0.25 && lag < 3, `picture is ${lag} s behind the wall clock`);
  const before = { position: player.position, at: elapsed(), frames };
  await sleep(500);
  assert.ok(Math.abs(player.position - before.position - (elapsed() - before.at)) < 0.15, "does not advance at the clip's speed");
  assert.ok(frames - before.frames >= 10, `only ${frames - before.frames} frames drawn in half a second at 30 fps`);

  const busyUntil = Date.now() + 700;
  while (Date.now() < busyUntil); // the event loop is blocked: no tick, no redraw
  await sleep(250);
  assert.ok(Math.abs(elapsed() - player.position - lag) < 0.3, `after a stall the lag went from ${lag} to ${elapsed() - player.position} s`);

  player.toggle();
  const paused = player.position;
  await sleep(400);
  assert.equal(player.position, paused);
  player.toggle();
  await until(() => player.position > paused + 0.15, "playback to go on after the pause");

  // A frame source, a sound player and a level meter (started again by the resume above).
  await until(() => pidsOf().length >= 3, "the media processes to start");
  const pids = pidsOf();
  player.stop();
  await sleep(300);
  assert.deepEqual(pids.filter(alive), [], "a media process outlived stop()");
});

// Seeking replaces the frame source while the old one still has output on its way. That output
// used to be mixed into the new stream: the picture ended a few frames later.
test("a seek during playback goes on playing from the new position", async (t) => {
  fakeMediaTools(t);
  const player = new Player("clip.mp4", 80, 24, false, () => {}, { fps: 30 });
  t.after(() => player.stop());
  player.play(0);
  await until(() => player.position > 0.3, "playback to get going");
  player.seek(5);
  await until(() => player.position > 5.3, "playback to go on after the seek");
  for (const _again of [1, 2, 3]) {
    player.seek(player.position + 5);
    await sleep(50);
  }
  const from = player.position;
  await until(() => player.position > from + 0.5, "playback to go on after three quick seeks");
  assert.equal(player.ended, false);
  assert.equal(player.error, undefined);
});

test("without a sound clock the picture goes by the wall clock: at once when ffplay is missing, after a short wait when it stays silent", async (t) => {
  const lagOnceGoing = async (player) => {
    const started = Date.now();
    player.play(0);
    await until(() => player.position > 0.3, "playback to get going");
    return (Date.now() - started) / 1000 - player.position;
  };
  fakeMediaTools(t, { ffplay: false });
  const missing = new Player("clip.mp4", 80, 24, false, () => {}, { fps: 25 });
  t.after(() => missing.stop());
  const lagWithoutFfplay = await lagOnceGoing(missing);
  missing.stop();
  assert.ok(lagWithoutFfplay < 0.4, `no ffplay: picture is ${lagWithoutFfplay} s behind the wall clock`);

  fakeMediaTools(t, { stats: false });
  const silent = new Player("clip.mp4", 80, 24, false, () => {}, { fps: 25 });
  t.after(() => silent.stop());
  const lagWithSilentFfplay = await lagOnceGoing(silent);
  assert.ok(lagWithSilentFfplay > 1.3 && lagWithSilentFfplay < 1.9, `silent ffplay: picture is ${lagWithSilentFfplay} s behind; the wait is 1.5 s`);
});

test("a looping GIF does not wait for sound", async (t) => {
  const pidsOf = fakeMediaTools(t);
  const gif = new Player("loop.gif", 40, 12, true, () => {}, { fps: 10 });
  t.after(() => gif.stop());
  const started = Date.now();
  gif.play(0);
  await until(() => gif.position > 0.3, "playback to get going");
  const lag = (Date.now() - started) / 1000 - gif.position;
  assert.ok(lag < 0.4, `picture is ${lag} s behind the wall clock`);
  assert.equal(pidsOf().length, 1, "a GIF needs the frame source only");
});

// A stand-in ffprobe for the viewer's probe: a ten-second clip at 30 fps.
function fakeProbe(dir) {
  writeFileSync(join(dir, "ffprobe"), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ streams: [{ width: 640, height: 360, codec_name: "h264", avg_frame_rate: "30/1" }], format: { duration: "10" } }));\n`);
  chmodSync(join(dir, "ffprobe"), 0o755);
  execFileSync(join(dir, "ffprobe"));
}

// The viewer now draws through the player pane; its status line must stay byte for byte what it was.
test("the video viewer's status line: state, time and duration, progress bar, and its key hints", async (t) => {
  fakeMediaTools(t);
  fakeProbe(process.env.PATH);
  const dir = tempDir(t);
  writeFileSync(join(dir, "clip.mp4"), "not really a video");
  const theme = createPacoTheme("dark");
  const viewer = new Viewer({ requestRender() {}, terminal: { rows: 40 } }, theme, entryOf(dir, "clip.mp4"), new StillCache(() => {}));
  t.after(() => viewer.dispose());
  await until(() => viewer.render(68, 20).status !== ` ${theme.fg("dim", "q back")}`, "the probe to answer");
  // Five seconds in and paused, so the position cannot move between the key and the check.
  viewer.handleInput("l");
  viewer.handleInput(" ");
  const hint = "space play/pause · ←/→ 5s · i insert · q back";
  const frame = viewer.render(68, 20);
  assert.equal(
    frame.status,
    ` ${theme.fg("accent", "⏸ 0:05 / 0:10")}  ${theme.fg("accent", "━━")}${theme.fg("dim", "──")}  ${theme.fg("dim", hint)}`,
  );
  assert.equal(piTui.visibleWidth(frame.status), 67);
  assert.equal(frame.body.length, 20);
  // At 40 columns there is no room for the bar; the page cuts the rest of the row.
  const narrow = viewer.render(40, 20);
  assert.equal(piTui.visibleWidth(narrow.status) <= 40, true);
  assert.match(narrow.status.replace(/\x1b\[[0-9;]*m/g, ""), /^ ⏸ 0:05 \/ 0:10    space play\/pause/);
});

// ── the player pane other extensions get over pi.events (docs/preview-design.md §5) ──────────

const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");
/** What the fake ffmpeg/ffplay were started with, in order: [name, ...args]. */
const callsOf = () => {
  const file = join(process.env.PATH, "calls");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};
const videoCalls = () => callsOf().filter(([name, ...args]) => name === "ffmpeg" && !args.includes("-vn"));
const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
const press = (type = "press") => ({ type, button: "left", x: 0, y: 0, screenX: 0, screenY: 0, width: 80, height: 24, shift: false, alt: false, ctrl: false });

function newPane(t, source, hint) {
  const pane = new PlayerPane(source, { tui: { requestRender() {} }, theme: createPacoTheme("dark"), ...(hint === undefined ? {} : { hint }) });
  t.after(() => pane.dispose());
  return pane;
}

/** Preview's factory against a stand-in `pi`: the bus handler, the shutdown handler. */
function loadPreview() {
  const handlers = {};
  let onRequest;
  createPreviewInlineExtension().factory({
    on(event, handler) { (handlers[event] ??= []).push(handler); },
    registerCommand() {},
    events: { on(channel, handler) { assert.equal(channel, PREVIEW_PLAYER_CHANNEL); onRequest = handler; return () => {}; } },
  });
  return { ask: (request) => onRequest(request), shutdown: () => handlers.session_shutdown.forEach((handler) => handler({}, {})) };
}

test("the bus handler fills the request before it returns, and leaves anything that is not an object alone", () => {
  const preview = loadPreview();
  assert.equal(PREVIEW_PLAYER_CHANNEL, "paco/preview/player/v1");
  const request = {};
  const returned = preview.ask(request);
  assert.equal(returned, undefined, "the handler must not be async: Pi runs it synchronously only up to its first await");
  assert.equal(typeof request.player.createPane, "function");
  for (const odd of [undefined, null, 42, "text", true]) assert.doesNotThrow(() => preview.ask(odd));
  const frozen = Object.freeze({});
  assert.doesNotThrow(() => preview.ask(frozen));
  assert.equal(frozen.player, undefined);
});

test("createPane rejects an empty video and a line break in a header, naming the header", async (t) => {
  const preview = loadPreview();
  const request = {};
  preview.ask(request);
  const host = { tui: { requestRender() {} }, theme: createPacoTheme("dark") };
  await assert.rejects(request.player.createPane({ video: "" }, host), /video is empty/);
  await assert.rejects(request.player.createPane({}, host), /video is empty/);
  await assert.rejects(request.player.createPane({ video: "https://example.test/v.mp4", headers: { Referer: "a\r\nX-Evil: 1" } }, host), /header "Referer" has a line break/);
  await assert.rejects(request.player.createPane({ video: "v.mp4", headers: { "X-Bad\n": "1" } }, host), /header "X-Bad\\n" has a line break/);
  const pane = await request.player.createPane({ video: "v.mp4", headers: { Referer: "https://example.test/" } }, host);
  t.after(() => pane.dispose());
  assert.equal(typeof pane.render, "function");
});

test("session_shutdown disposes every pane preview handed out: their processes end and they draw stopped", async (t) => {
  const pidsOf = fakeMediaTools(t);
  const preview = loadPreview();
  const request = {};
  preview.ask(request);
  const host = { tui: { requestRender() {} }, theme: createPacoTheme("dark") };
  const kept = await request.player.createPane({ video: "a.mp4", duration: 10 }, host);
  const returned = await request.player.createPane({ video: "b.mp4", duration: 10 }, host);
  t.after(() => { kept.dispose(); returned.dispose(); });
  kept.render(80, 24);
  returned.render(80, 24);
  await until(() => pidsOf().length >= 6, "both panes' processes to start");
  returned.dispose(); // the caller gave this one back already
  preview.shutdown();
  await sleep(300);
  assert.deepEqual(pidsOf().filter(alive), [], "a pane's process outlived session_shutdown");
  const started = pidsOf().length;
  assert.match(plain(kept.render(80, 24).body.join("\n")), /stopped/);
  await sleep(200);
  assert.equal(pidsOf().length, started, "a disposed pane started playing again");
});

const sessionEnded = "createPane: this player belongs to a session that has ended; ask on paco/preview/player/v1 again";

test("after session_shutdown an API kept from that session rejects createPane, and nothing plays", async (t) => {
  const pidsOf = fakeMediaTools(t);
  const preview = loadPreview();
  const request = {};
  preview.ask(request);
  preview.shutdown();
  const host = { tui: { requestRender() {} }, theme: createPacoTheme("dark") };
  await assert.rejects(request.player.createPane({ video: "a.mp4", duration: 10 }, host), (error) => error.message === sessionEnded);
  await sleep(200);
  assert.deepEqual(pidsOf(), [], "a media process started for a session that has ended");
});

test("a session that ends while createPane is loading the pane rejects it too, and nothing is left playing", async (t) => {
  const pidsOf = fakeMediaTools(t);
  const preview = loadPreview();
  const request = {};
  preview.ask(request);
  const host = { tui: { requestRender() {} }, theme: createPacoTheme("dark") };
  // The import is cached by now (PlayerPane is imported above), but createPane still awaits it:
  // the shutdown fired right after the call lands before the check that follows the await.
  const pending = request.player.createPane({ video: "a.mp4", duration: 10 }, host);
  preview.shutdown();
  await assert.rejects(pending.then((pane) => { t.after(() => pane.dispose()); return pane; }), (error) => error.message === sessionEnded);
  await sleep(200);
  assert.deepEqual(pidsOf().filter(alive), [], "a media process outlived the session");
});

test("a pane sends headers as one -headers argument before -i, to the video ffmpeg and to ffplay", async (t) => {
  fakeMediaTools(t);
  const pane = newPane(t, { video: "https://example.test/v.mp4", headers: { Referer: "https://example.test/", "User-Agent": "test" }, duration: 10 });
  pane.render(80, 24);
  await until(() => callsOf().length >= 3, "the media processes to start");
  const headers = "Referer: https://example.test/\r\nUser-Agent: test\r\n";
  for (const name of ["ffmpeg", "ffplay"]) {
    const args = callsOf().find(([called, ...rest]) => called === name && !rest.includes("-vn")).slice(1);
    assert.equal(argAfter(args, "-headers"), headers, `${name} did not get the headers`);
    assert.ok(args.indexOf("-headers") < args.indexOf("-i"), `${name}: -headers must come before -i`);
    assert.equal(argAfter(args, "-i"), "https://example.test/v.mp4");
  }
});

test("a pane plays a separate audio stream through ffplay, the video through ffmpeg", async (t) => {
  fakeMediaTools(t);
  const pane = newPane(t, { video: "video.mp4", audio: "audio.m4a" });
  pane.render(80, 24);
  // Each process logs its own call as it starts: wait for both, not just the first one to log.
  await until(() => callsOf().some(([name]) => name === "ffplay") && videoCalls().length > 0, "ffplay and the video ffmpeg to start");
  assert.equal(argAfter(callsOf().find(([name]) => name === "ffplay"), "-i"), "audio.m4a");
  assert.equal(argAfter(videoCalls()[0], "-i"), "video.mp4");
  assert.equal(callsOf().some(([name, ...args]) => name === "ffplay" && args.includes("video.mp4")), false);
});

test("pane keys: space pauses, l/→ and h/← seek 5 s, g goes to the start, other keys are not taken", (t) => {
  fakeMediaTools(t);
  const pane = newPane(t, { video: "clip.mp4", duration: 20 });
  const time = () => plain(pane.render(80, 24).status).slice(1, 14);
  assert.equal(pane.handleInput(" "), false, "nothing to pause before the first render");
  time();
  assert.equal(pane.handleInput(" "), true);
  assert.equal(time(), "⏸ 0:00 / 0:20");
  assert.equal(pane.handleInput("l"), true);
  assert.equal(time(), "⏸ 0:05 / 0:20");
  assert.equal(pane.handleInput("\x1b[C"), true);
  assert.equal(time(), "⏸ 0:10 / 0:20");
  assert.equal(pane.handleInput("h"), true);
  assert.equal(time(), "⏸ 0:05 / 0:20");
  assert.equal(pane.handleInput("\x1b[D"), true);
  assert.equal(time(), "⏸ 0:00 / 0:20");
  pane.handleInput("l");
  assert.equal(pane.handleInput("g"), true);
  assert.equal(time(), "⏸ 0:00 / 0:20");
  assert.equal(pane.handleInput("p"), true);
  assert.equal(time().slice(0, 1), "▶");
  for (const key of ["q", "i", "\x1b", "x"]) assert.equal(pane.handleInput(key), false, `took ${JSON.stringify(key)}`);
});

test("pane mouse: a click on the picture pauses, a click on the bar seeks by the duration, without a duration it does nothing", (t) => {
  fakeMediaTools(t);
  const pane = newPane(t, { video: "clip.mp4", duration: 20 });
  pane.render(80, 24);
  assert.equal(pane.handleMouse(press(), 10, 5), true);
  // "⏸ 0:00 / 0:20" is 13 wide and the hint 25: the bar starts at column 16 and is 36 wide.
  assert.equal(plain(pane.render(80, 24).status).slice(1, 14), "⏸ 0:00 / 0:20");
  assert.equal(pane.handleMouse(press(), 16 + 7, 24), true);
  assert.equal(plain(pane.render(80, 24).status).slice(1, 14), "⏸ 0:04 / 0:20");
  assert.equal(pane.handleMouse(press("drag"), 16 + 35, 24), true);
  assert.equal(plain(pane.render(80, 24).status).slice(1, 14), "⏸ 0:20 / 0:20");
  assert.equal(pane.handleMouse(press("release"), 10, 5), false);
  assert.equal(pane.handleMouse(press("drag"), 10, 5), false, "a drag over the picture does not toggle");

  const open = newPane(t, { video: "live.mp4" });
  open.render(80, 24);
  open.handleInput(" ");
  const before = plain(open.render(80, 24).status);
  assert.doesNotMatch(before, / \/ /, "no duration: only the time played");
  assert.equal(open.handleMouse(press(), 40, 24), false);
  assert.equal(plain(open.render(80, 24).status), before);
});

test("dispose stops every process, can be called twice, and a disposed pane draws stopped without playing again", async (t) => {
  const pidsOf = fakeMediaTools(t);
  const pane = newPane(t, { video: "clip.mp4", duration: 10 }, "q back");
  pane.render(80, 24);
  await until(() => pidsOf().length >= 3, "the media processes to start");
  const pids = pidsOf();
  pane.dispose();
  pane.dispose();
  await sleep(300);
  assert.deepEqual(pids.filter(alive), [], "a media process outlived dispose()");
  const frame = pane.render(80, 24);
  assert.match(plain(frame.body.join("\n")), /stopped/);
  assert.equal(frame.body.length, 24);
  assert.equal(plain(frame.status), " q back");
  assert.equal(pane.handleInput(" "), false);
  await sleep(200);
  assert.equal(pidsOf().length, pids.length, "render after dispose started a process");

  const never = newPane(t, { video: "clip.mp4" });
  never.dispose();
  assert.match(plain(never.render(80, 24).body.join("\n")), /stopped/);
  await sleep(200);
  assert.equal(pidsOf().length, pids.length, "a pane disposed before its first render started a process");
});

test("a pane's body is exactly height rows and nothing is wider than the pane, at 40, 80 and 120 columns", (t) => {
  fakeMediaTools(t);
  for (const width of [40, 80, 120]) {
    for (const source of [{ video: "clip.mp4", duration: 3725 }, { video: "clip.mp4" }]) {
      for (const hint of [undefined, "i insert · q back"]) {
        const pane = newPane(t, source, hint);
        const frame = pane.render(width, 20);
        assert.equal(frame.body.length, 20, `${width} columns`);
        for (const line of frame.body) assert.ok(piTui.visibleWidth(line) <= width, `a body row is ${piTui.visibleWidth(line)} wide at ${width}`);
        assert.ok(piTui.visibleWidth(frame.status) <= width, `the status is ${piTui.visibleWidth(frame.status)} wide at ${width}`);
        pane.dispose();
      }
    }
  }
});

test("a resized pane goes on from the same position, paused or playing", async (t) => {
  fakeMediaTools(t);
  // The frame source started for the new size: its scale filter is as high as 29 rows of picture.
  const rowsPx = `min(${Math.min(640, 29 * piTui.getCellDimensions().heightPx)},ih)`;
  const resized = async (video) => {
    const call = () => videoCalls().find((args) => argAfter(args, "-i") === video && argAfter(args, "-vf").includes(rowsPx));
    await until(() => call() !== undefined, "the resized frame source");
    return call();
  };
  const paused = newPane(t, { video: "paused.mp4", duration: 20 });
  paused.render(80, 24);
  paused.handleInput(" ");
  paused.handleInput("l");
  assert.equal(plain(paused.render(120, 30).status).slice(1, 14), "⏸ 0:05 / 0:20");
  assert.equal(argAfter(await resized("paused.mp4"), "-ss"), "5", "the resized player did not start at the old position");

  const playing = newPane(t, { video: "playing.mp4", duration: 20 });
  playing.render(80, 24);
  await until(() => callsOf().some(([name, ...args]) => name === "ffplay" && args.includes("playing.mp4")), "playback to start");
  await sleep(600);
  playing.render(120, 30);
  const from = Number(argAfter(await resized("playing.mp4"), "-ss"));
  assert.ok(from > 0, `the resized player started at ${from}`);
  assert.equal(plain(playing.render(120, 30).status).slice(1, 2), "▶");
});

const playerExtension = fileURLToPath(new URL("./fixtures/preview-player-extension.mjs", import.meta.url));
const reportsIn = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

test("another extension gets the player in the TUI when it asks, also after /reload, and not while it is loading", (t) => {
  const out = join(tempDir(t), "reports.jsonl");
  const { screens } = runApp(t, [
    ["waitReady"], ["type", "/askplayer"], ["key", "enter"], ["waitFor", "PLAYER:", { screen: true }], ["screen", "first"],
    ["type", "/reload"], ["key", "enter"], ["waitFor", "Reloaded", { screen: true }],
    ["type", "/askplayer"], ["key", "enter"], ["waitFor", "PLAYER:createPane:new", { screen: true }],
    ["key", "ctrl+d"],
  ], { extensions: [playerExtension], env: { PACO_PLAYER_PROBE_OUT: out } });
  assert.match(shown(screens.first), /PLAYER:createPane:first/);
  // User extensions load before the built-in ones: asking in the factory gets nothing, every time.
  assert.deepEqual(reportsIn(out), ["PLAYER-AT-LOAD:none", "PLAYER:createPane:first", "PLAYER-AT-LOAD:none", "PLAYER:createPane:new"]);
});

test("an API kept across /reload rejects createPane, saying to ask again", (t) => {
  const out = join(tempDir(t), "reports.jsonl");
  runApp(t, [
    ["waitReady"], ["type", "/askplayer"], ["key", "enter"], ["waitFor", "PLAYER:", { screen: true }],
    ["type", "/reload"], ["key", "enter"], ["waitFor", "Reloaded", { screen: true }],
    ["type", "/stalepane clip.mp4"], ["key", "enter"], ["waitFor", "STALE-PANE:", { screen: true }],
    ["key", "ctrl+d"],
  ], { extensions: [playerExtension], env: { PACO_PLAYER_PROBE_OUT: out }, files: { "clip.mp4": "not really a video" } });
  assert.equal(reportsIn(out).find((line) => line.startsWith("STALE-PANE:")), `STALE-PANE:rejected: ${sessionEnded}`);
});

test("in -p preview is not loaded: an extension that asks gets no player", (t) => {
  const root = tempDir(t);
  const home = join(root, "home");
  mkdirSync(join(home, ".paco"), { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [playerExtension] }));
  const out = join(root, "reports.jsonl");
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "--no-project", "-p", "/askplayer"], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1", PACO_PLAYER_PROBE_OUT: out },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(reportsIn(out), ["PLAYER-AT-LOAD:none", "PLAYER:none:first"]);
});

test("a pane another extension still holds is disposed by /reload and /new: no process is left and it draws stopped", (t) => {
  fakeMediaTools(t);
  const bin = process.env.PATH;
  const media = { pattern: `${bin}/ff` };
  const { marks, screens } = runApp(t, [
    ["waitReady"], ["type", "/holdpane clip.mp4"], ["key", "enter"], ["waitFor", "PANE-HELD", { screen: true }],
    ["pgrep", { ...media, mark: "held", expectCount: 3, timeoutMs: 10_000 }],
    ["type", "/reload"], ["key", "enter"], ["waitFor", "Reloaded", { screen: true }],
    ["pgrep", { ...media, mark: "afterReload", expectCount: 0 }],
    ["type", "/panestate"], ["key", "enter"], ["waitFor", "PANE-STATE:", { screen: true }], ["screen", "state"],
    ["type", "/holdpane clip.mp4"], ["key", "enter"], ["waitFor", "PANE-HELD", { screen: true }],
    ["pgrep", { ...media, mark: "heldAgain", expectCount: 3, timeoutMs: 10_000 }],
    ["type", "/new"], ["key", "enter"], ["wait", 500],
    ["pgrep", { ...media, mark: "afterNew", expectCount: 0 }],
    ["key", "ctrl+d"],
  ], { extensions: [playerExtension], env: { PATH: `${bin}:/usr/bin:/bin` }, files: { "clip.mp4": "not really a video" } });
  assert.equal(marks.held.split("\n").length, 3, "the held pane was not playing (video, sound, meter)");
  assert.equal(marks.afterReload, "", "a held pane's process outlived /reload");
  assert.match(shown(screens.state), /PANE-STATE:stopped/);
  assert.equal(marks.heldAgain.split("\n").length, 3);
  assert.equal(marks.afterNew, "", "a held pane's process outlived /new");
});
