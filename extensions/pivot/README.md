# Pivot

Use `/pivot` or `Ctrl+Alt+N` in an ordinary interactive Pi session to copy a launch command. Paste it into a new terminal with the Pivot extension loaded. The command returns to the session's current working directory and forks the saved session. It carries a custom session directory when Pi uses one. Otherwise, Pi chooses the storage directory for that working directory on launch. It does not open a terminal or interrupt the original session. If Pi has not saved the session yet, there is nothing to copy.

On an explicit request to open the fork, the agent uses the reported `cwd` and `command` array with `rex_terminal` to create its own split with `shell: "none"` and verifies Pi starts there. It never sends input to an existing pane.

The first interactive message in the new session tells the model to use the inherited conversation as background and to work on the new request. The framing becomes part of that message, not a system prompt or a separate turn. Slash commands, headless inputs and inputs sent by extensions do not use up the framing. The frame stays pending until the framed user message starts, even if an earlier input is handled by another extension or refused before the run.

The copied command sets `--pivot` to declare intent. Pi records that intent against the new session's ID, so reopening the session preserves it and copying its history into another fork does not transfer it. A plain `--fork`, `/fork`, `/clone`, or extension-created child adds no framing.

Pivot uses Pi's clipboard and session APIs. It has no separate store or settings.
