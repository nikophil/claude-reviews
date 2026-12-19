package localreviews;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import javax.swing.tree.DefaultMutableTreeNode;
import javax.swing.tree.TreeNode;
import java.util.Collections;
import java.util.List;

/**
 * Run by build.sh: fails the build when Placement leaves out or lets in the wrong threads, when raw HTML gets through a message,
 * or when the navigation, the Replied mark, a suggestion, the balloon of a Send or the Markdown copy of the threads goes wrong,
 * when the listeners of a port, read in /proc/net/tcp to tell a server of another account, come out wrong,
 * when the files of the tool window group wrong by directory, or when the window of a thread cuts its excerpt wrong.
 */
final class PlacementCheck {
    private PlacementCheck() {}

    public static void main(String[] args) throws java.io.IOException {
        JsonObject session = JsonParser.parseString("""
            { "threads": [
              { "id": 1, "resolved": false, "anchor": { "path": "a.php", "side": "new" }, "at": { "start": 2, "end": 3 } },
              { "id": 2, "resolved": false, "anchor": { "path": "a.php", "side": "old" }, "at": { "start": 5, "end": 5 } },
              { "id": 3, "resolved": true, "anchor": { "path": "a.php", "side": "new" }, "at": { "start": 7, "end": 7 } },
              { "id": 4, "resolved": false, "anchor": { "path": "a.php", "side": "new" }, "at": null },
              { "id": 5, "resolved": false, "anchor": { "path": "b.php", "side": "new" }, "at": { "start": 1, "end": 1 } },
              { "id": 6, "resolved": false, "anchor": { "path": "a.php", "side": "new" }, "at": { "start": 9, "end": 12 } }
            ] }""").getAsJsonObject();

        check(ids(Placement.threads(session, "a.php", "new")).equals(List.of(1, 3, 6)), "the placed threads of a.php on the new side, Resolved included");
        check(ids(Placement.threads(session, "a.php", "old")).equals(List.of(2)), "the thread of a.php on the old side");
        check(Placement.end(Placement.threads(session, "a.php", "new").get(2)) == 12, "the last line of a thread's place");
        check(Placement.startClaude(JsonParser.parseString("{ \"worktree\": \"/home/me/src/app\" }").getAsJsonObject()).equals("cd /home/me/src/app && claude"), "the command that starts a Claude session");
        check(Placement.startClaude(JsonParser.parseString("{ \"worktree\": \"/home/me/my app's\" }").getAsJsonObject()).equals("cd '/home/me/my app'\\''s' && claude"), "the command quotes a worktree with a space or a quote");
        check(!Placement.claude(JsonParser.parseString("{ \"claudeSession\": false }").getAsJsonObject()), "no Claude session reads the session");
        check(Placement.claude(new JsonObject()), "a server without the field takes a Claude session for granted");
        JsonArray diffed = JsonParser.parseString("[{ \"path\": \"c.php\" }]").getAsJsonArray();
        check(Placement.navigable(session, diffed, "b.php") && Placement.navigable(session, diffed, "c.php") && !Placement.navigable(session, diffed, "README.md"),
            "the arrows of the threads in a file of an unresolved thread or of the diff, not in another one");
        JsonObject resolved = JsonParser.parseString("{ \"threads\": [{ \"id\": 1, \"resolved\": true, \"anchor\": { \"path\": \"c.php\", \"side\": \"new\" } }] }").getAsJsonObject();
        check(!Placement.navigable(resolved, diffed, "c.php"), "no arrows once every thread is Resolved");
        check(Placement.blocked(JsonParser.parseString("{ \"claudeBlocked\": true }").getAsJsonObject()) && !Placement.blocked(new JsonObject()), "Blocked as the server says, never from a server without the field");
        JsonObject statuses = JsonParser.parseString("""
            { "threads": [
              { "id": 1, "resolved": false, "status": "open", "anchor": { "path": "a.php", "side": "new" }, "messages": [{ "date": "x" }, { "date": null }] },
              { "id": 2, "resolved": false, "status": "open", "anchor": { "path": "a.php", "side": "old" }, "messages": [{ "date": "x" }] },
              { "id": 3, "resolved": false, "status": "waiting-for-claude", "anchor": { "path": "a.php", "side": "new" }, "messages": [{ "date": "x" }] },
              { "id": 4, "resolved": true, "status": "resolved", "anchor": { "path": "a.php", "side": "new" }, "messages": [{ "date": null }] },
              { "id": 5, "resolved": false, "status": "open", "anchor": { "path": "b.php", "side": "new" }, "messages": [{ "date": "x" }] }
            ] }""").getAsJsonObject();
        check(java.util.Arrays.equals(Placement.counts(statuses, "a.php"), new int[] {1, 1, 1}), "waiting for Claude, Pending outside Resolved threads, Resolved, of one file");
        check(java.util.Arrays.equals(Placement.counts(statuses, null), new int[] {1, 1, 1}), "the same counts for the whole session");
        check(ThreadView.status(statuses.getAsJsonArray("threads").get(0).getAsJsonObject()).isEmpty(), "an open thread shows no status");
        JsonObject resolvedPending = JsonParser.parseString("""
            { "claudeSession": true, "approvedAt": null, "threads": [
              { "id": 1, "resolved": true, "status": "resolved", "anchor": { "path": "a.php", "side": "new" }, "messages": [{ "author": "me", "date": null }] }
            ] }""").getAsJsonObject();
        JsonObject approved = resolvedPending.deepCopy();
        approved.addProperty("approvedAt", "2026-11-14T10:00:00.000Z");
        check(Placement.approveRefusal(statuses) != null, "Approve greyed while a thread not Resolved has a Pending message");
        check(Placement.approveRefusal(resolvedPending) == null, "the Pending messages of a Resolved thread let Approve through");
        check(Placement.approveRefusal(approved) != null && Placement.sendRefusal(approved) != null, "Approve and Send greyed on an approved session");
        check(Placement.sendRefusal(resolvedPending) == null, "a Send without a Pending message takes its Snapshot");
        JsonObject noClaude = JsonParser.parseString("{ \"claudeSession\": false, \"worktree\": \"/a\", \"threads\": [] }").getAsJsonObject();
        check(Placement.sendRefusal(noClaude) == null && Placement.sendWarning(noClaude).endsWith("cd /a && claude"), "a Send without a Claude session goes, with how to start one");
        check(Placement.sendWarning(resolvedPending) == null, "no warning with a Claude session");
        check(ReviewDiffAction.sent(2, false).equals("2 messages sent to Claude") && ReviewDiffAction.sent(1, false).equals("1 message sent to Claude"), "the messages a Send published");
        check(ReviewDiffAction.sent(0, true).equals("The review message sent to Claude"), "a Send of a review message alone");
        check(ReviewDiffAction.sent(1, true).equals("1 message and the review message sent to Claude"), "a Send of messages and a review message");
        JsonObject waiting = JsonParser.parseString("""
            { "id": "s", "threads": [{ "id": 1, "resolved": false, "status": "waiting-for-claude", "messages": [{ "author": "me", "date": "x" }] }] }""").getAsJsonObject();
        JsonObject resolvedByMe = JsonParser.parseString("""
            { "id": "s", "threads": [{ "id": 1, "resolved": true, "status": "resolved", "messages": [{ "author": "me", "date": "x" }] }] }""").getAsJsonObject();
        JsonObject answered = JsonParser.parseString("""
            { "id": "s", "threads": [{ "id": 1, "resolved": false, "status": "open", "messages": [{ "author": "me", "date": "x" }, { "author": "claude", "date": "y" }] }] }""").getAsJsonObject();
        check(Placement.repliedEverywhere(waiting, answered), "Claude replied in every thread");
        check(!Placement.repliedEverywhere(waiting, resolvedByMe), "no notification when I resolve the last thread waiting for Claude");
        java.nio.file.Path tmp = java.nio.file.Files.createTempDirectory("placement");
        java.nio.file.Path repo = java.nio.file.Files.createDirectories(tmp.resolve("repo/sub"));
        java.nio.file.Path file = java.nio.file.Files.createFile(repo.resolve("a.php"));
        java.nio.file.Path link = java.nio.file.Files.createSymbolicLink(tmp.resolve("link"), tmp.resolve("repo"));
        for (java.nio.file.Path made : List.of(tmp, tmp.resolve("repo"), repo, file, link)) made.toFile().deleteOnExit();
        check("sub/a.php".equals(Placement.relative(tmp.resolve("repo").toString(), file.toString())), "a file of the worktree, opened in a sub-folder of it");
        check("sub/a.php".equals(Placement.relative(tmp.resolve("repo").toString(), link.resolve("sub/a.php").toString())), "a file reached through a symlink");
        check("sub/gone/b.php".equals(Placement.relative(link.toString(), repo.resolve("gone/b.php").toString())), "a deleted file of the worktree");
        check(Placement.relative(repo.toString(), tmp.resolve("repo/c.php").toString()) == null, "a file out of the worktree");
        check(ThreadView.lines(session.getAsJsonArray("threads").get(1).getAsJsonObject()).equals("Line -5"), "the place of a thread on the old side");
        JsonObject outdated = JsonParser.parseString("""
            { "anchor": { "side": "new", "start": 3, "end": 5 }, "at": null }""").getAsJsonObject();
        check(ThreadView.lines(outdated).equals("Lines +3 to +5"), "an Outdated thread at the lines of its Anchor");
        JsonObject belowDeletion = JsonParser.parseString("""
            { "side": "new", "start": 3, "end": 4, "hunk": { "header": "@@ -1,9 +1,4 @@", "lines": [
              { "type": "context", "oldNo": 1, "newNo": 1, "text": "a" }, { "type": "context", "oldNo": 2, "newNo": 2, "text": "b" },
              { "type": "del", "oldNo": 3, "newNo": null, "text": "x1" }, { "type": "del", "oldNo": 4, "newNo": null, "text": "x2" },
              { "type": "del", "oldNo": 5, "newNo": null, "text": "x3" }, { "type": "del", "oldNo": 6, "newNo": null, "text": "x4" },
              { "type": "context", "oldNo": 7, "newNo": 3, "text": "c" }, { "type": "del", "oldNo": 8, "newNo": null, "text": "y" },
              { "type": "add", "oldNo": null, "newNo": 4, "text": "d" }] } }""").getAsJsonObject();
        check(ThreadWindow.excerpt(belowDeletion).equals("-x2\n-x3\n-x4\n c\n-y\n+d"), "the excerpt of a thread from 3 lines above its range, whatever their side");
        JsonObject nearTop = JsonParser.parseString("""
            { "side": "old", "start": 2, "end": 2, "hunk": { "header": "@@ -1,2 +1,1 @@", "lines": [
              { "type": "context", "oldNo": 1, "newNo": 1, "text": "a" }, { "type": "del", "oldNo": 2, "newNo": null, "text": "b" }] } }""").getAsJsonObject();
        check(ThreadWindow.excerpt(nearTop).equals("@@ -1,2 +1,1 @@\n a\n-b"), "a whole excerpt keeps its header");
        JsonObject outOfDiff = JsonParser.parseString("""
            { "side": "new", "start": 7, "end": 8, "hunk": null, "lines": ["e", "f"] }""").getAsJsonObject();
        check(ThreadWindow.excerpt(outOfDiff).equals("e\nf"), "the lines of an Anchor out of the diff");
        check(ThreadView.escapeHtml("a <img src=x> `<b>` b").equals("a &lt;img src=x> `<b>` b"), "raw HTML escaped outside a code span, kept in it");
        check(ThreadView.escapeHtml("```php\n$a = <<<X;\n```\n<i>").equals("```php\n$a = <<<X;\n```\n&lt;i>"), "raw HTML escaped after a code block, kept in it");
        check(ThreadView.escapeHtml("~~~\n<?php\n~~~").equals("~~~\n<?php\n~~~"), "a code block of tildes kept as written");
        check(ThreadView.escapeHtml("`<?php`").equals("`<?php`"), "a code span kept as written");
        check(ThreadView.escapeHtml("``a<b``").equals("``a<b``"), "a code span of two backticks kept as written");
        // Each of these reaches the converter as raw HTML unless escaped.
        for (String raw : List.of(
            "a ` <p style=x>", "\\`<p>`", "    ```\n<p>", "```x`\n<p>", "- a\n  ```\n<p>",
            "`a\\`<p>`", "x `a\n`<p>` y`", "```\nx\r```\n<p>\n```", "```\n```\t\n<p>\n```", "```\n    ```\n<p>\n```",
            "  ```\nx\n```\n<p>\n```", "  ~~~\nx\n~~~\n<p>\n~~~", "~~~ x`\n<p>\n~~~", "- ~~~\n  ~~~\n<p>",
            "~~~\n| a |\n|---|\n~~~\nx\n~~~\n<p>\n~~~", "[a]:\n```\n<p>\n```", "[a\n```\nb]: /u\n<p>", "-[ ] [a]:\n```\n<p>\n```", "```\n- ```\n<p>")) {
            check(!ThreadView.escapeHtml(raw).contains("<p"), "raw HTML escaped: " + raw);
        }
        check(ThreadView.name("me").equals("You") && ThreadView.name("claude").equals("Claude"), "the authors named as in the web page");
        check(ThreadView.withoutLoads("<p style=\"background-image:url(http://h/)\">a</p><td background='http://h/'>").equals("<p>a</p><td>"), "no attribute that loads a URL");
        check(ThreadView.withoutLoads("<span style=\"color:#0033b3;background-color:#fff\">url(a)</span>").equals("<span style=\"color:#0033b3;background-color:#fff\">url(a)</span>"), "the colors of the code and its text kept");
        check(ThreadView.withoutLoads("<object classid=\"javax.swing.JButton\"></object><link rel=stylesheet href=http://h/><p>a</p>")
            .equals("&lt;object classid=\"javax.swing.JButton\">&lt;/object>&lt;link rel=stylesheet href=http://h/><p>a</p>"), "a tag the converter never writes shows as text");

        JsonObject wholeFile = JsonParser.parseString("""
            { "threads": [
              { "id": 1, "resolved": false, "anchor": { "path": "a.php", "side": "new", "start": 0, "end": 0 }, "at": { "start": 0, "end": 0 } },
              { "id": 2, "resolved": false, "anchor": { "path": "a.php", "side": "old", "start": 0, "end": 0 }, "at": null }
            ] }""").getAsJsonObject();
        check(ids(Placement.threads(wholeFile, "a.php", "new")).equals(List.of(1)), "a thread on the whole file placed while its file is there");
        check(ThreadView.lines(wholeFile.getAsJsonArray("threads").get(0).getAsJsonObject()).equals("File"), "a thread on the whole file reads File");
        check(ThreadView.lines(wholeFile.getAsJsonArray("threads").get(1).getAsJsonObject()).equals("File"), "an Outdated thread on the whole file reads File too");

        JsonArray sentThreads = JsonParser.parseString("""
            [
              { "id": 1, "resolved": false, "messages": [{ "author": "me", "date": "2026-11-14T10:05:00.000Z" }, { "author": "claude", "date": "2026-11-14T10:06:00.000Z" }] },
              { "id": 2, "resolved": false, "messages": [{ "author": "claude", "date": "2026-11-14T10:04:00.000Z" }, { "author": "me", "date": "2026-11-14T10:05:00.000Z" }] },
              { "id": 3, "resolved": false, "messages": [{ "author": "claude", "date": "2026-11-14T10:05:00.000Z" }] },
              { "id": 4, "resolved": true, "messages": [{ "author": "me", "date": "2026-11-14T10:05:00.000Z" }, { "author": "claude", "date": "2026-11-14T10:06:00.000Z" }] },
              { "id": 5, "resolved": false, "messages": [{ "author": "me", "date": "2026-11-14T10:05:00.000Z" }, { "author": "claude", "date": "2026-11-14T10:06:00.000Z" }, { "author": "me", "date": null }] }
            ]""").getAsJsonArray();
        check(Placement.replied(sentThreads.get(0).getAsJsonObject()), "Claude replied after my last sent message in the thread, whatever the Sends since");
        check(!Placement.replied(sentThreads.get(1).getAsJsonObject()), "Claude wrote before my last sent message only");
        check(!Placement.replied(sentThreads.get(2).getAsJsonObject()), "nothing replied before I sent a message in the thread");
        check(!Placement.replied(sentThreads.get(3).getAsJsonObject()), "no Replied on a Resolved thread, as in the web page");
        check(Placement.replied(sentThreads.get(4).getAsJsonObject()), "Replied until my answer is sent, not while it is Pending");
        JsonArray unsorted = JsonParser.parseString("""
            [{ "id": 1, "anchor": { "start": 2 }, "at": { "start": 20 } }, { "id": 2, "anchor": { "start": 9 }, "at": null }, { "id": 3, "anchor": { "start": 0 }, "at": { "start": 0 } }]""").getAsJsonArray();
        check(ids(Placement.byLine(unsorted.asList().stream().map(JsonElement::getAsJsonObject).toList())).equals(List.of(3, 2, 1)),
            "the threads by line, a thread on the whole file first, an Outdated one at the line of its Anchor");

        List<Boolean> stops = List.of(false, true, false, true, true, false);
        check(Placement.step(stops, -1, true) == 1 && Placement.step(stops, -1, false) == 4, "from no selection, the first or the last thread");
        check(Placement.step(stops, 1, true) == 3 && Placement.step(stops, 3, false) == 1, "the next and the previous thread");
        check(Placement.step(stops, 4, true) == 1 && Placement.step(stops, 1, false) == 4, "around at the ends");
        check(Placement.step(stops, 2, true) == 3 && Placement.step(stops, 2, false) == 1, "from a file, the thread after or before it");
        check(Placement.step(List.of(false, true), 1, true) == 1, "the only thread stays");
        check(Placement.step(List.of(false, false), -1, true) == -1, "no thread to go to");

        check(ThreadView.suggestion("", "a\n  b").equals("```suggestion\na\n  b\n```"), "a suggestion of the lines of the thread");
        check(ThreadView.suggestion("Rather:", "a").equals("Rather:\n```suggestion\na\n```"), "a suggestion on its own lines, after the text typed");
        check(ThreadView.suggestion("Rather:\n", "a").equals("Rather:\n```suggestion\na\n```"), "no blank line added after a line break");
        check(ThreadView.suggestion("", "```php\n````").equals("`````suggestion\n```php\n````\n`````"), "a fence longer than the backticks of the lines");

        JsonObject copied = JsonParser.parseString("""
            { "threads": [
              { "id": 1, "resolved": false, "status": "waiting-for-claude", "anchor": { "path": "a.txt", "side": "new", "start": 2, "end": 2 }, "at": { "start": 2, "end": 2 },
                "messages": [{ "author": "me", "body": "Why?", "date": "x" }, { "author": "me", "body": "Not sent", "date": null }] },
              { "id": 2, "resolved": false, "status": null, "anchor": { "path": "a.txt", "side": "new", "start": 5, "end": 5 }, "at": { "start": 5, "end": 5 },
                "messages": [{ "author": "me", "body": "Pending only", "date": null }] },
              { "id": 3, "resolved": true, "status": "resolved", "anchor": { "path": "src/b.php", "side": "old", "start": 3, "end": 4 }, "at": { "start": 3, "end": 4 },
                "messages": [{ "author": "me", "body": "Gone?\\n\\n- yes", "date": "x" }] },
              { "id": 4, "resolved": false, "status": "open", "anchor": { "path": "c.md", "side": "new", "start": 0, "end": 0 }, "at": { "start": 0, "end": 0 },
                "messages": [{ "author": "me", "body": "Split it", "date": "x" }, { "author": "claude", "body": "Because…", "date": "y" }] }
            ] }""").getAsJsonObject();
        check(ThreadView.markdown(copied).equals("""
            ### `a.txt` line +2 · Waiting for Claude

            **You**: Why?

            ### `src/b.php` lines -3 to -4 · Resolved

            **You**: Gone?

            - yes

            ### `c.md` file

            **You**: Split it

            **Claude**: Because…
            """), "the threads with a sent message as Markdown, Pending messages left out, ended by a newline as in the web page");
        check(ThreadView.markdown(JsonParser.parseString("{ \"threads\": [] }").getAsJsonObject()).isEmpty(), "no thread, no Markdown");
        // /proc/net/tcp then /proc/net/tcp6: a listener of uid 1000 on 127.0.0.1:0xA609, a connection of uid 1001 from that port,
        // a listener of 1001 on 0.0.0.0:7778, one of 1002 on [::ffff:127.0.0.1]:0xA609.
        String proc = """
              sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
               0: 0100007F:A609 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 84322 1 0000000000000000 100 0 0 10 0
               1: 0100007F:A609 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1001        0 0 1 0000000000000000 20 4 30 10 -1
               2: 00000000:1E62 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 7964741 1 0000000000000000 100 0 0 10 0
               0: 0000000000000000FFFF00000100007F:A609 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1002        0 10494914 1 0000000000000000 100 0 0 10 0
            """;
        check(Server.listeners(proc, 0xA609).equals(List.of(1000, 1002)), "the listeners of a port, IPv4 or IPv6, a connection from it left out");
        check(Server.listeners(proc, 7778).equals(List.of(1001)), "a listener on any address");
        check(Server.listeners(proc, 1234).isEmpty(), "no listener on a free port");

        DefaultMutableTreeNode root = new DefaultMutableTreeNode();
        for (String path : List.of("a.php", "src/Mapping/Driver/XmlDriver.php", "src/Tools/Validator.php", "tests/ORM/Mapping/A.php", "tests/ORM/Mapping/xml/User.xml", "tests/ORM/Tools/T.php")) {
            JsonObject changed = new JsonObject();
            changed.addProperty("path", path);
            DefaultMutableTreeNode node = new DefaultMutableTreeNode(changed);
            node.add(new DefaultMutableTreeNode("#1"));
            root.add(node);
        }
        ReviewToolWindow.Dir.group(root);
        check(tree(root, "").equals("""
            src
              Mapping/Driver
                XmlDriver.php
                  #1
              Tools
                Validator.php
                  #1
            tests/ORM
              Mapping
                xml
                  User.xml
                    #1
                A.php
                  #1
              Tools
                T.php
                  #1
            a.php
              #1
            """), "the files under their directories, the directories first, a directory that holds only a directory merged with it");
        check(((ReviewToolWindow.Dir) ((DefaultMutableTreeNode) root.getFirstChild().getChildAt(0)).getUserObject()).path().equals("src/Mapping/Driver"), "a merged directory keeps the path of the deepest");

        JsonObject guide = JsonParser.parseString("""
            { "intent": "Echo 4.", "chapters": [
              { "title": "The long files", "body": "Read c.php first.", "files": [{ "path": "src/c.php", "summary": "Sixty lines." }, { "path": "long.php" }] },
              { "title": "Gone", "body": "On another base.", "files": [{ "path": "old.php" }] },
              { "title": "The echo", "body": "a.php echoes 4.", "files": [{ "path": "a.php" }] }
            ] }""").getAsJsonObject();
        DefaultMutableTreeNode chapters = files("a.php", "long.php", "next.php", "src/c.php", "z.php");
        Guide.group(chapters, guide);
        check(tree(chapters, "").equals("""
            Résumé
            The long files
              c.php
                #1
              long.php
                #1
            The echo
              a.php
                #1
            Not in the guide
              next.php
                #1
              z.php
                #1
            """), "the summary, then the chapters in the order of the guide, each file in the order of its chapter, a chapter without a file left out, then the files left out in their order");
        check(((Guide.Chapter) ((DefaultMutableTreeNode) chapters.getChildAt(2)).getUserObject()).number() == 3, "a chapter keeps its number in the guide");
        DefaultMutableTreeNode placed = files("a.php", "src/c.php");
        Guide.group(placed, guide);
        check(tree(placed, "").equals("""
            Résumé
            The long files
              c.php
                #1
            The echo
              a.php
                #1
            """), "no Not in the guide when the guide places every file");
        // On another base, c.php only shows for its thread.
        DefaultMutableTreeNode unchanged = files("a.php", "src/c.php");
        ((JsonObject) ((DefaultMutableTreeNode) unchanged.getChildAt(1)).getUserObject()).addProperty("status", "unchanged");
        Guide.group(unchanged, guide);
        check(tree(unchanged, "").equals("""
            Résumé
            The echo
              a.php
                #1
            Not in the guide
              c.php
                #1
            """), "a chapter whose files are all out of the diff left out, a file of its threads under Not in the guide");
        check("Chapter 1 of 3 · The long files — Sixty lines.".equals(Guide.line(guide, "src/c.php")), "the line above the diff, with the sentence of the file");
        check("Chapter 1 of 3 · The long files".equals(Guide.line(guide, "long.php")), "the line above the diff of a file without a sentence");
        check("Not in the guide".equals(Guide.line(guide, "z.php")), "the line above the diff of a file the guide leaves out");
        List<String> shown = List.of("a.php", "long.php", "src/c.php", "z.php");
        check(Guide.chapter(guide, "a.php") == 2 && Guide.chapter(guide, "z.php") == -1, "the chapter that places a file, none for a file left out");
        check(Guide.files(guide, 0, shown).equals(List.of("src/c.php", "long.php")) && Guide.files(guide, 1, shown).isEmpty(), "the files of a chapter in its order, those of the diff only");
        check(Guide.next(guide, 0, 1, shown) == 2 && Guide.next(guide, 2, -1, shown) == 0, "the next and the previous chapter, over one without a file of the diff");
        check(Guide.next(guide, 2, 1, shown) == -1 && Guide.next(guide, 0, -1, shown) == -1, "no chapter after the last nor before the first");
        check(Guide.narration(guide, "src/c.php", shown, "long.php"::equals).equals("""
            Read c.php first.

            - ☐ **`c.php`** — Sixty lines.
            - ☑ [`long.php`](localreviews:1)
            """), "the text of the banner: the body of the chapter, then its files, a link to each but the one shown, marked when Viewed");

        JsonObject document = JsonParser.parseString("""
            { "intent": "Echo 4.", "diagram": "flowchart LR\\n  c --> long", "chapters": [
              { "title": "The long files", "body": "Read c.php first.", "files": [{ "path": "src/c.php", "summary": "Sixty lines." }, { "path": "long.php" }] },
              { "title": "The echo", "body": "a.php echoes 4.", "files": [{ "path": "a.php" }] }
            ] }""").getAsJsonObject();
        check(Guide.markdown(document, "Guide written on main (3f2a9c1) · Today 10:05").equals("""
            # Guide

            Guide written on main (3f2a9c1) · Today 10:05

            Echo 4.

            ```mermaid
            flowchart LR
              c --> long
            ```

            ## 1. The long files

            Read c.php first.

            - `src/c.php` — Sixty lines.
            - `long.php`

            ## 2. The echo

            a.php echoes 4.

            - `a.php`
            """), "the guide as one document: its line, the intent, the diagram, then each chapter with its files");
        JsonObject html = JsonParser.parseString("""
            { "intent": "Echo <b>4</b>.", "diagram": "flowchart LR", "chapters": [
              { "title": "The <i>long</i> files", "body": "See ![the logo](https://example.com/a.png).", "files": [{ "path": "src/c.php", "summary": "<u>Sixty</u> lines." }] }
            ] }""").getAsJsonObject();
        String escaped = Guide.markdown(html, "Guide written on #12 Fix <img src=\"https://example.com/t.png\"> (3f2a9c1) · Today 10:05");
        check(!escaped.contains("<img") && escaped.contains("#12 Fix &lt;img"), "the line of the guide escaped: a title of a PR names its base");
        check(!escaped.contains("<b>") && !escaped.contains("<i>") && !escaped.contains("<u>") && escaped.contains("&lt;b>4&lt;/b>"), "the raw HTML of the guide escaped, as in a message");
        check(escaped.contains("See [the logo](https://example.com/a.png).") && !escaped.contains("!["), "an image of the guide a link, which loads nothing");
        JsonObject fenced = JsonParser.parseString("""
            { "intent": "I.", "diagram": "flowchart LR\\n```\\n<img src=x>", "chapters": [
              { "title": "T", "body": "B.", "files": [{ "path": "a`b.php" }] }
            ] }""").getAsJsonObject();
        String kept = Guide.markdown(fenced, "");
        check(kept.contains("\n````mermaid\nflowchart LR\n```\n<img src=x>\n````\n"), "a diagram that holds a fence stays in its block, closed by a longer one");
        check(kept.contains("- `` a`b.php ``\n"), "a path that holds a backtick stays in its code span");

        check(Placement.newest(session) == 6, "the thread a write just opened has the largest id of the session");
        System.out.println("PlacementCheck: ok");
    }

    private static String tree(TreeNode node, String indent) {
        StringBuilder text = new StringBuilder();
        for (TreeNode child : Collections.list(node.children())) {
            Object shown = ((DefaultMutableTreeNode) child).getUserObject();
            String path = shown instanceof JsonObject file ? file.get("path").getAsString() : null;
            text.append(indent).append(shown instanceof ReviewToolWindow.Dir dir ? dir.name() : shown instanceof Guide.Chapter chapter ? chapter.title()
                : path != null ? path.substring(path.lastIndexOf('/') + 1) : shown).append('\n');
            text.append(tree(child, indent + "  "));
        }
        return text.toString();
    }

    /** A root with a node per file, in this order, each with one thread. */
    private static DefaultMutableTreeNode files(String... paths) {
        DefaultMutableTreeNode root = new DefaultMutableTreeNode();
        for (String path : paths) {
            JsonObject changed = new JsonObject();
            changed.addProperty("path", path);
            changed.addProperty("status", "modified");
            DefaultMutableTreeNode node = new DefaultMutableTreeNode(changed);
            node.add(new DefaultMutableTreeNode("#1"));
            root.add(node);
        }
        return root;
    }

    private static List<Integer> ids(List<JsonObject> threads) {
        return threads.stream().map(thread -> thread.get("id").getAsInt()).toList();
    }

    private static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
    }
}
