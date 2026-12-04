package localreviews;

import com.intellij.openapi.command.WriteCommandAction;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileEditor.FileEditor;
import com.intellij.openapi.fileEditor.FileEditorManager;
import com.intellij.openapi.fileEditor.OpenFileDescriptor;
import com.intellij.openapi.fileEditor.TextEditorWithPreview;
import com.intellij.openapi.fileTypes.FileTypeManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.Key;
import com.intellij.testFramework.LightVirtualFile;

/** The Guide tab of a project: the guide as a read-only Markdown document, on the preview alone. */
final class GuideTab {
    private static final Key<LightVirtualFile> FILE = Key.create("localreviews.guideTab");

    private GuideTab() {}

    /** Opens the tab on `markdown`, or selects it with this text. */
    static void open(Project project, String markdown) {
        LightVirtualFile file = project.getUserData(FILE);
        if (file == null) {
            file = new LightVirtualFile("Guide.md", FileTypeManager.getInstance().getFileTypeByExtension("md"), "");
            file.setWritable(false);
            project.putUserData(FILE, file);
        }
        text(project, file, markdown);
        new OpenFileDescriptor(project, file).navigate(true);
        // The layout of this editor only: setLayout() would change the one the IDE keeps for every .md file.
        // ponytail: without JCEF the preview is empty, and the buttons of the tab show the source; JBCefApp is in a plugin this one does not depend on.
        for (FileEditor editor : FileEditorManager.getInstance(project).getEditors(file)) {
            if (editor instanceof TextEditorWithPreview split) {
                split.setState(new TextEditorWithPreview.MyFileEditorState(TextEditorWithPreview.Layout.SHOW_PREVIEW, null, null, split.isVerticalSplit()));
            }
        }
    }

    /** Replaces the text of the tab, without opening it. */
    static void update(Project project, String markdown) {
        LightVirtualFile file = project.getUserData(FILE);
        if (file != null) text(project, file, markdown);
    }

    static void close(Project project) {
        LightVirtualFile file = project.getUserData(FILE);
        if (file != null) FileEditorManager.getInstance(project).closeFile(file);
    }

    private static void text(Project project, LightVirtualFile file, String markdown) {
        Document document = FileDocumentManager.getInstance().getDocument(file);
        if (document == null || document.getText().equals(markdown)) return;
        WriteCommandAction.runWriteCommandAction(project, () -> {
            document.setReadOnly(false);
            document.setText(markdown);
            document.setReadOnly(true);
        });
    }
}
