# Markdown file editor launch

Another extension can ask the Markdown reader app to edit one local Markdown file in a Rex pane.
The reader owns the editor, its drafts and its saves; the requesting extension only starts it.
Neither side imports the other or reads the other's stores.

Current consumer: Config, which offers Edit for the Markdown files of the resources that Pi
loads, and opens the reader beside its own Config pane.

## Finding the app

The Markdown extension publishes its settings under the
[extension configuration contract](extension-config.md). The consumer reads two of them from
that publication:

- `markdown.app`: the installed reader application.
- `markdown.dir`: the reader's document store directory.

If the Markdown extension does not publish in this process, the editor is unavailable. The
consumer says so; it does not guess a path.

## Capability

The app's `Contents/Resources/build.json` must hold `"contract": 1`, `"editorOpen": 1` and
`"pane": 1`. Without them, or when the record is unreadable, the consumer refuses the request and
names the reason. It offers no other way to open the file.

## Launch

The program is the reader's pane editor:

```text
<markdown.app>/Contents/MacOS/MarkdownReader --editor --surface pane --store <markdown.dir> --intent file <absolute file path>
```

The consumer starts it in a Rex split through the
[terminal pane presentation](terminal-pane.md), with the argument vector above and an
[origin](terminal-origin.md) captured with the inherited Rex route of the pane the request
came from. The path is the absolute path of an existing regular file. The reader puts its
editor over that pane and follows it when the pane moves, resizes or changes tab, so the pane
moves, closes and takes focus with Rex's own controls. Typing changes only a private draft;
Save writes the file itself, and the reader detects a change made outside it. The launch
creates no stored snapshot and no published document.

Without an exact Rex pane to open beside, the consumer refuses with the reason and opens nothing
else: no separate window and no other terminal. A `created` pane result does not establish that
the reader rendered the file. The consumer reports the other outcomes of the pane contract as
they are and never retries an uncertain launch.

## Changes

The Markdown extension keeps these arguments and the `editorOpen` and `pane` markers stable
while this convention names them. A change to either updates this document and its consumers in
the same change.
