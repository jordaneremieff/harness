# Markdown file editor launch

Another extension can ask the Markdown reader app to open one local Markdown file for editing.
The reader owns the editor, its drafts and its saves; the requesting extension only starts it.
Neither side imports the other or reads the other's stores.

Current consumer: Config, which offers Edit for the Markdown files of the resources that Pi
loads.

## Finding the app

The Markdown extension publishes its settings under the
[extension configuration contract](extension-config.md). The consumer reads two of them from
that publication:

- `markdown.app`: the installed reader application.
- `markdown.dir`: the reader's document store directory.

If the Markdown extension does not publish in this process, the editor is unavailable. The
consumer says so; it does not guess a path.

## Capability

The app's `Contents/Resources/build.json` must hold `"editorOpen": 1`. Without it, or when
the record is unreadable, the consumer refuses the request and names the reason. It offers no
other way to open the file.

## Launch

```text
/usr/bin/open -n -a <markdown.app> --args --editor --surface window --store <markdown.dir> --intent file <absolute file path>
```

Pass the arguments literally, as an argument vector, never through a shell. The path is the
absolute path of an existing regular file. The reader opens it in an editor window. Typing
changes only a private draft; Save writes the file itself, and the reader detects a change made
outside it. The launch creates no stored snapshot and no published document.

A zero exit status from `open` means that macOS accepted the launch, not that the window shows
the file. The consumer reports the launch in those terms and never retries an uncertain launch.

## Changes

The Markdown extension keeps these arguments and the `editorOpen` marker stable while this
convention names them. A change to either updates this document and its consumers in the same
change.
