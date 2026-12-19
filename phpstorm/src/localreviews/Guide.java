package localreviews;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import javax.swing.tree.DefaultMutableTreeNode;
import javax.swing.tree.TreeNode;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

/** The guide of a session, as the tool window and the diff show it. */
final class Guide {
    private Guide() {}

    /** A Chapter node of the tree, `number` from 1; the summary is number 0 and « Not in the guide » -1, without a body: they show the intent. */
    record Chapter(int number, String title, String body) {}

    static final String LEFT_OUT = "Not in the guide";

    /** The first row of the tree, and a link of the banner: they open the whole guide, its intent and its diagram first. The one label in French, by choice. */
    static final Chapter SUMMARY = new Chapter(0, "Résumé", null);

    /** The scheme of the links of `narration`, followed by the index of the file in `files`. */
    static final String LINK = "localreviews:";

    /** The guide of `session`, null without one. */
    static JsonObject of(JsonObject session) {
        return session != null && session.get("guide") instanceof JsonObject guide ? guide : null;
    }

    /**
     * Moves the file nodes under `root` under the Chapter nodes of `guide`, after its summary, in its order, each file in the order of its chapter,
     * then under « Not in the guide » those no chapter places, in the order they had; a chapter without a file stays out, as « Not in the guide » when empty.
     * A file out of the diff, which only its threads show, goes under « Not in the guide »: a chapter keeps only the files of the diff.
     */
    static void group(DefaultMutableTreeNode root, JsonObject guide) {
        Map<String, DefaultMutableTreeNode> files = new LinkedHashMap<>();
        for (TreeNode file : Collections.list(root.children())) {
            files.put(((JsonObject) ((DefaultMutableTreeNode) file).getUserObject()).get("path").getAsString(), (DefaultMutableTreeNode) file);
        }
        root.removeAllChildren();
        root.add(new DefaultMutableTreeNode(SUMMARY));
        JsonArray chapters = guide.getAsJsonArray("chapters");
        for (int i = 0; i < chapters.size(); i++) {
            JsonObject chapter = chapters.get(i).getAsJsonObject();
            DefaultMutableTreeNode node = new DefaultMutableTreeNode(new Chapter(i + 1, chapter.get("title").getAsString(), chapter.get("body").getAsString()));
            for (JsonElement file : chapter.getAsJsonArray("files")) {
                String path = file.getAsJsonObject().get("path").getAsString();
                DefaultMutableTreeNode placed = files.get(path);
                if (placed != null && !((JsonObject) placed.getUserObject()).get("status").getAsString().equals("unchanged")) node.add(files.remove(path));
            }
            if (node.getChildCount() > 0) root.add(node);
        }
        if (files.isEmpty()) return;
        DefaultMutableTreeNode left = new DefaultMutableTreeNode(new Chapter(-1, LEFT_OUT, null));
        files.values().forEach(left::add);
        root.add(left);
    }

    /**
     * The guide as one Markdown document: title, the line `written`, intent, diagram, then each chapter with its files.
     * As in a message, its raw HTML is escaped and an image becomes a link, which loads nothing.
     */
    // ponytail: `![` becomes `[` everywhere, in code too; an HTML image is escaped, nothing else is filtered.
    static String markdown(JsonObject guide, String written) {
        // The diagram and the paths between fences longer than any run of backticks in them, which would close them early.
        String diagram = guide.get("diagram").getAsString();
        String fence = "`".repeat(Math.max(3, ticks(diagram) + 1));
        StringBuilder text = new StringBuilder("# Guide\n\n").append(prose(written)).append("\n\n").append(prose(guide.get("intent").getAsString()))
            .append("\n\n").append(fence).append("mermaid\n").append(diagram).append('\n').append(fence).append('\n');
        JsonArray chapters = guide.getAsJsonArray("chapters");
        for (int i = 0; i < chapters.size(); i++) {
            JsonObject chapter = chapters.get(i).getAsJsonObject();
            text.append("\n## ").append(i + 1).append(". ").append(prose(chapter.get("title").getAsString()))
                .append("\n\n").append(prose(chapter.get("body").getAsString())).append("\n\n");
            for (JsonElement element : chapter.getAsJsonArray("files")) {
                JsonObject file = element.getAsJsonObject();
                String path = file.get("path").getAsString();
                text.append("- ").append(code(path));
                if (file.get("summary") instanceof JsonElement summary && summary.isJsonPrimitive()) text.append(" — ").append(prose(summary.getAsString()));
                text.append('\n');
            }
        }
        return text.toString();
    }

    /** `text` in a code span, between more backticks than any run in it. */
    private static String code(String text) {
        String span = "`".repeat(ticks(text) + 1);
        String pad = span.length() > 1 ? " " : "";
        return span + pad + text + pad + span;
    }

    /** The longest run of backticks in `text`. */
    private static int ticks(String text) {
        int longest = 0;
        int run = 0;
        for (char c : text.toCharArray()) {
            run = c == '`' ? run + 1 : 0;
            longest = Math.max(longest, run);
        }
        return longest;
    }

    private static String prose(String markdown) {
        return ThreadView.escapeHtml(markdown).replace("![", "[");
    }

    /** The index of the chapter that places `path`, -1 without one. */
    static int chapter(JsonObject guide, String path) {
        JsonArray chapters = guide.getAsJsonArray("chapters");
        for (int i = 0; i < chapters.size(); i++) {
            for (JsonElement file : chapters.get(i).getAsJsonObject().getAsJsonArray("files")) {
                if (file.getAsJsonObject().get("path").getAsString().equals(path)) return i;
            }
        }
        return -1;
    }

    /** The files of the chapter `chapter`, in its order, those of `diff` only. */
    static List<String> files(JsonObject guide, int chapter, Collection<String> diff) {
        List<String> files = new ArrayList<>();
        for (JsonElement file : guide.getAsJsonArray("chapters").get(chapter).getAsJsonObject().getAsJsonArray("files")) {
            String path = file.getAsJsonObject().get("path").getAsString();
            if (diff.contains(path)) files.add(path);
        }
        return files;
    }

    /** The chapter after `chapter`, or before it when `step` is -1, that has a file of `diff`; -1 without one. */
    static int next(JsonObject guide, int chapter, int step, Collection<String> diff) {
        for (int i = chapter + step; i >= 0 && i < guide.getAsJsonArray("chapters").size(); i += step) {
            if (!files(guide, i, diff).isEmpty()) return i;
        }
        return -1;
    }

    /** « Chapter 2 of 4 · Storage ». */
    static String heading(JsonObject guide, int chapter) {
        JsonArray chapters = guide.getAsJsonArray("chapters");
        return "Chapter " + (chapter + 1) + " of " + chapters.size() + " · " + chapters.get(chapter).getAsJsonObject().get("title").getAsString();
    }

    /** The banner above the diff of `path`, folded: « Chapter 2 of 4 · Storage — Stores the guide. », « Not in the guide ». */
    static String line(JsonObject guide, String path) {
        int chapter = chapter(guide, path);
        if (chapter < 0) return LEFT_OUT;
        String summary = summary(guide, chapter, path);
        return heading(guide, chapter) + (summary == null ? "" : " — " + summary);
    }

    /** The banner above the diff of `path`, unfolded: the body of its chapter, then the files of the chapter in `diff`, each a link but `path`, checked when `viewed`. */
    static String narration(JsonObject guide, String path, Collection<String> diff, Predicate<String> viewed) {
        int chapter = chapter(guide, path);
        StringBuilder text = new StringBuilder(guide.getAsJsonArray("chapters").get(chapter).getAsJsonObject().get("body").getAsString()).append("\n\n");
        List<String> files = files(guide, chapter, diff);
        for (int i = 0; i < files.size(); i++) {
            String file = files.get(i);
            String name = code(file.substring(file.lastIndexOf('/') + 1));
            text.append(viewed.test(file) ? "- ☑ " : "- ☐ ").append(file.equals(path) ? "**" + name + "**" : "[" + name + "](" + LINK + i + ")");
            String summary = summary(guide, chapter, file);
            if (summary != null) text.append(" — ").append(summary);
            text.append('\n');
        }
        return text.toString();
    }

    /** The sentence of `path` in the chapter `chapter`, null without one. */
    private static String summary(JsonObject guide, int chapter, String path) {
        for (JsonElement element : guide.getAsJsonArray("chapters").get(chapter).getAsJsonObject().getAsJsonArray("files")) {
            JsonObject file = element.getAsJsonObject();
            if (file.get("path").getAsString().equals(path)) return file.get("summary") instanceof JsonElement summary && summary.isJsonPrimitive() ? summary.getAsString() : null;
        }
        return null;
    }
}
