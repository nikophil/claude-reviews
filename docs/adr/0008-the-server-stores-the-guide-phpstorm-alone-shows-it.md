# The server stores the guide, PhpStorm alone shows it

Claude writes the Guide of a session with the `write_guide` tool of the mod, which posts it to the server; the server keeps it in the session file, and every route of a session returns it.
Only the PhpStorm client shows it, in the tree of its tool window regrouped by chapter, in a banner above each diff and in an editor tab; the web page and VS Code ignore the field.

The guide is written by the Claude side and read by a client, which [ADR 0004](0004-clients-and-mod-separated-by-the-api.md) only lets meet through the API: the server is the one place both reach.
The server checks each path of a guide against the diff of the session's base, and stamps the base and the tree it was written on;
it cannot check that a line range written by a model points at the right code, so a chapter holds whole files.
PhpStorm alone, because the two usages of the guide, a big change Claude wrote and a colleague's PR checked out in a worktree, are reviewed in the IDE;
its tree, Viewed and Next Thread then follow the chapters without a change, while the page and VS Code would each need a rendering of their own.

## Considered Options

- The guide as threads that Claude opens: every client would show them, they would count as Waiting for Claude or Replied and in the inbox, and carry no order.
- A route of its own, `GET /guide`, and a marker in the session: one more exception to "each route returns the whole session", to spare the guide in the 2 s poll.
- A "Write guide" button in PhpStorm: a request the poll of the mod reads, a third kind of prompt owed, and rules for a click mid-turn or without a Claude session;
  a choice of `/review-local`, run in a Claude session that exists, replaces it.
- Chapters of line ranges, as a tour: the server cannot check them, and a range stays where Claude changed the code since.
