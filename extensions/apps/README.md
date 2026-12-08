# Apps in panes

A terminal pane can hold a real macOS application window. The window fills the pane, follows it when the layout changes and stays usable directly. Ask an agent to open a supported app in a pane.

The pane runs App Pane, a small native program. It finds its own pane on screen, moves the app's window onto it through Accessibility, and keeps it there.

## Using an app pane

Click the window in the pane to work in it. The app becomes the active application and takes the keyboard; its menus, shortcuts and text fields behave as they always do. Click another pane to go back to the terminal. While the terminal is in front, the pane keeps showing the app through a live image of its window, so a page, a chat or a build log stays visible beside the conversation. A click on that image, or a key typed in the pane, hands the keyboard back to the app.

When the pane's tab is hidden, the window waits just outside a bottom corner of the screen, on the side away from any other display, so it never shows over another tab. It returns when the tab comes back. When a layout change makes Rex rebuild the pane, the window stays where it is until the pane is found again, instead of leaving for the corner and coming back.

The window follows the pane as Rex moves and resizes it. If the app does not take the pane's size at once, the pane asks again. While the app does not answer, the pane waits for it without holding up the terminal.

- A browser (Brave, Chrome, Edge, Vivaldi, Chromium or Safari) gets a new window for the pane, at an address when one is given. `:tab` followed by Enter in the pane's terminal opens a tab in that window; `:tab https://example.com` opens it at an address. Neither command targets the front window. When the browser opens the window or a tab, it does not keep the keyboard. Closing the pane closes the window it created, even when the pane's tab is hidden. Before it asks a parked window to close, the pane returns it to its original position so you can answer any browser prompt.
- For links that another app sends to a Chromium browser, App Pane prefers the browser pane in the Rex window under the pointer, or in Rex's front window. If that window has no browser pane, App Pane prefers a visible browser window outside the panes when one exists. With two browser panes in one tab, the one you used last takes the links. While the browser itself is the active app, you choose its windows as usual.
- For a non-browser, App Pane requests a fresh window in a new instance of the exact app. With no file or folder given, it creates a blank `Untitled.txt` in its own unique directory under `~/Library/Application Support/App Pane/Documents`. Only apps that macOS lists as handlers for plain text qualify. App Pane keeps the file so that edits are not lost.
- To attach to a non-browser window, name part of its title. The exact app must already have one running instance, and only one window may match. App Pane does not start an app or reopen a window to satisfy an attach request.
- Closing a non-browser pane leaves the document and app open. App Pane returns a window that it moved to its original frame if it can still verify and move that window. It does not close the app or answer save prompts. If that window closes, the pane ends rather than taking a replacement.
- `q` in the pane closes it.

A window that another pane already shows stays in that pane. A window with a minimum size larger than the pane keeps its size, and the pane says so.

## Agents

`apps_show` takes `app` (a name, a bundle identifier, or an absolute `.app` path) and at most one selector: `url` for a fresh browser window, `path` for an existing absolute file or folder in a fresh non-browser window, or `window` to attach by title. Use `action: "launch"` when asked to show the app beside the conversation in Rex. From interactive Pi with a verified Rex pane on a local Unix socket, it requests one split on the right without taking focus. It refuses a tab that is already zoomed rather than end its zoom. The result separates the new block receipt from the presentation check. The check uses the exact block in the invoking pane's tab, not its position within that tab. It does not retry or select another tab when the check fails.

Without `action`, or with `action: "plan"`, the tool still returns `show`, the program and arguments for custom placement, and opens no pane. That route does not verify presentation. A successful create, an HTTP response, and a placeholder are not substitutes for the launch check.

Keep the block ID returned when the app pane opens. To open a new browser tab, send the text `:tab https://example.com` and the Enter key to **that block**, not to the focused pane or the browser application. The pane accepts one HTTP or HTTPS address, or no address for a blank tab. Read its reply before sending another request. If the pane or its window is gone, do not retry in the front window. A system URL opener follows the browser's window order, and global keyboard shortcuts follow system focus. Use a standalone window only if the request authorises it and you can target it explicitly.

The pane's first lines identify the browser process and scripting window when the pane created one. To inspect a page or act on it, use the browser tools on a tab in that process and window, within the browser access that the operator configured. Attaching an existing window by title does not give the pane ownership of it or a `:tab` target.

## Setup and permissions

On macOS, interactive Pi checks `<agentDir>/apps/AppPane.app` at startup and on `/reload`, without delaying either. The check keeps an app built from identical inputs or a clean, later commit of the same history. A missing or other differing build starts a background install. An install in progress stays quiet. Each background install retries at most one command if the operating system returns `EAGAIN` when it tries to start that command. The install keeps its lock during the short delay. Other failures are not retried. If the install fails, later automatic checks do not retry the same inputs. Pi names the log if it exists and leaves the repair to the delivery owner. `/apps update` still requests an explicit rebuild from the loaded sources. Neither path replaces another app at the destination. Open a new pane to use the new build; panes already open keep theirs. See [Native app updates](../../docs/conventions/native-app-updates.md).

Both plan and launch require an App Pane build that advertises window isolation. Launch also requires presentation status. A new native build refuses old non-browser commands, even if an older Pi process still returns such a plan. To invoke App Pane directly, prefix the non-browser arguments with `--window-isolation-v1`, then pass `--app` and at most one of `--path` or `--window`. Browser commands are unchanged. Builds without the required capabilities are refused before split creation. The App Pane process reports missing Accessibility separately through its exit code. It does not switch tabs, take focus or grant permissions to prove presentation. The launch check reads one `app-pane/presentation` idle record in the exact new block. Its fixed message distinguishes a selected window, confirmed docking for that window, and current presentation. Current presentation needs a verified terminal anchor and window-server evidence for the docked window or a mirror with a renderable image. If that evidence is lost, App Pane no longer reports presentation; an earlier stage describes progress, not visibility. Only explicit launch enables the record and its WindowServer scans, at most once per existing quarter-second tick for 19 seconds from native startup. App Pane clears the record at expiry or on exit and starts no watcher. The result is a point-in-time report, not proof of composited pixels, page contents or continued visibility. Read the pane's own text for additional detail and browser window identity when needed.

The terminal needs Accessibility to place the window. Creating a browser window uses Apple Events for that browser and opens it in the browser's existing profile, with its sign-ins. If a permission blocks the requested task, ask the operator only for that grant. Leave the decision in any native macOS prompt to the operator. The window itself does not grant access to signed-in data.

Screen Recording is for the live image while the terminal is in front. If access is missing, App Pane requests it at most once per pane process and shows its own text in place of the image. The window still works while its app is active; use the pane's normal focus handoff if that serves the request. If the task needs the live image and macOS access was granted, check the pane again. If it still reports that Rex must reopen, arrange an authorised restart when Rex's live work is safe to interrupt, then confirm the image in the requested pane. Do not quit Rex to acquire capture when the task works without it.

## Limits

A fresh non-browser request needs a supported target, a new app instance returned by macOS, and exactly one Accessibility window that reports the requested local document or folder. An explicit path must already exist and macOS must list the exact app as a handler. Single-instance apps, old-instance redirects, other restored documents, multiple windows, and apps that do not expose the target are not substitutes. Fresh and attach both require a standard, visible, non-minimised window and a verified window-server identity before App Pane locks and moves it. If App Pane refuses the dock after an open request, macOS or the app might already have opened a standalone window or document. App Pane leaves it alone. The new instance shares the app's normal data and settings; this is window isolation, not an app sandbox or a way to suppress restoration or macOS security prompts.

The window is the app's own window placed over the pane; the terminal does not embed it. Content that the terminal draws over the pane, such as a floating pane, is visible only while the terminal is in front. The first click on the live image activates the app and does not reach the page. Windows live on one desktop: a window on another desktop does not move to the pane.

Chromium opens links from other apps in its last-used window. App Pane can change that order but cannot give an arbitrary external link an explicit destination. Safari's choice of window is unconfirmed. A window attached by title takes no part in this routing. If every browser window is in a pane, a link from a Rex tab without a browser pane may still open in a pane.

## Files and checks

- `index.ts` registers `apps_show` and `/apps`.
- `show.ts` checks requests and builds the pane program's arguments. `launch.ts` uses the [terminal pane adapter](../../docs/conventions/terminal-pane.md) for creation and the bounded check.
- `app-update.ts` and `native/build.mts` build and install App Pane.
- `native/` holds App Pane. `AppPaneCore` parses requests and pane input, matches apps, calculates geometry and decides which browser window takes links (`LinkPolicy`). `AppPane` owns the window and sends Apple Events to its browser process; `LinkTarget` reads and changes the browser's window order for links. It uses the shared `native-pane` package to find and follow its pane.

Run `node --test extensions/apps/*.test.mts` and `node extensions/apps/native/build.mts test`.
