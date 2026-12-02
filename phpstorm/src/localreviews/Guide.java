package localreviews;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import javax.swing.tree.DefaultMutableTreeNode;
import javax.swing.tree.TreeNode;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/** The guide of a session, as the tool window and the diff show it. */
final class Guide {
    private Guide() {}

    /** A Chapter node of the tree, `number` from 1; « Not in the guide » is number 0, without a body: it shows the intent. */
    record Chapter(int number, String title, String body) {}

    static final String LEFT_OUT = "Not in the guide";

    /** The guide of `session`, null without one. */
    static JsonObject of(JsonObject session) {
        return session != null && session.get("guide") instanceof JsonObject guide ? guide : null;
    }

    /**
     * Moves the file nodes under `root` under the Chapter nodes of `guide`, in its order, each file in the order of its chapter,
     * then under « Not in the guide » those no chapter places, in the order they had; a chapter without a file stays out, as « Not in the guide » when empty.
     * A file out of the diff, which only its threads show, goes under « Not in the guide »: a chapter keeps only the files of the diff.
     */
    static void group(DefaultMutableTreeNode root, JsonObject guide) {
        Map<String, DefaultMutableTreeNode> files = new LinkedHashMap<>();
        for (TreeNode file : Collections.list(root.children())) {
            files.put(((JsonObject) ((DefaultMutableTreeNode) file).getUserObject()).get("path").getAsString(), (DefaultMutableTreeNode) file);
        }
        root.removeAllChildren();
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
        DefaultMutableTreeNode left = new DefaultMutableTreeNode(new Chapter(0, LEFT_OUT, null));
        files.values().forEach(left::add);
        root.add(left);
    }

    /** The line above the diff of `path`: « Chapter 2 of 4 · Storage — Stores the guide. », « Not in the guide »; null without a guide. */
    static String line(JsonObject guide, String path) {
        if (guide == null) return null;
        JsonArray chapters = guide.getAsJsonArray("chapters");
        for (int i = 0; i < chapters.size(); i++) {
            JsonObject chapter = chapters.get(i).getAsJsonObject();
            for (JsonElement element : chapter.getAsJsonArray("files")) {
                JsonObject file = element.getAsJsonObject();
                if (!file.get("path").getAsString().equals(path)) continue;
                String line = "Chapter " + (i + 1) + " of " + chapters.size() + " · " + chapter.get("title").getAsString();
                return file.get("summary") instanceof JsonElement summary && summary.isJsonPrimitive() ? line + " — " + summary.getAsString() : line;
            }
        }
        return LEFT_OUT;
    }
}
