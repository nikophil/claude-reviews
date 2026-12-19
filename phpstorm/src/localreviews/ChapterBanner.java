package localreviews;

import com.google.gson.JsonObject;
import com.intellij.icons.AllIcons;
import com.intellij.ide.BrowserUtil;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.Disposer;
import com.intellij.ui.components.ActionLink;
import com.intellij.ui.components.JBHtmlPane;
import com.intellij.ui.components.JBLabel;
import com.intellij.ui.components.JBScrollPane;
import com.intellij.util.ui.JBUI;

import javax.swing.JPanel;
import javax.swing.SwingConstants;
import javax.swing.event.HyperlinkEvent;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.FlowLayout;
import java.awt.event.ActionListener;
import java.awt.event.ComponentAdapter;
import java.awt.event.ComponentEvent;
import java.awt.event.MouseAdapter;
import java.awt.event.MouseEvent;
import java.util.List;
import java.util.Map;

/**
 * Above the diff of a file, the chapter of the guide that places it: its title, its body and links to its files, to the chapters around and to the summary.
 * Unfolded on the first file of the chapter, one line on the others, until a click on its title chooses for the whole chapter.
 */
final class ChapterBanner extends JPanel {
    private static final long serialVersionUID = 1L;

    /**
     * The guide of a diff, the paths of the files of this diff, `shown` without its binary files, which the diff leaves out,
     * and the chapters a click folded or unfolded there, read and written on the EDT.
     */
    record Place(JsonObject guide, List<String> files, List<String> shown, Map<Integer, Boolean> unfolded) {}

    private final transient Project project;
    private final transient Place place;
    private final String path;
    /** The chapter of the file, from 0, -1 when the guide leaves the file out. */
    private final int chapter;
    private final ActionLink title = new ActionLink("", (ActionListener) e -> toggle());
    private final JBLabel viewed = new JBLabel();
    private final JBHtmlPane text = new JBHtmlPane();
    private final JBScrollPane scroll;
    private String narrated;
    private int width;

    ChapterBanner(Project project, Place place, String path, Disposable parent) {
        super(new BorderLayout());
        this.project = project;
        this.place = place;
        this.path = path;
        chapter = Guide.chapter(place.guide(), path);
        setBackground(JBUI.CurrentTheme.Banner.INFO_BACKGROUND);
        setBorder(JBUI.Borders.compound(JBUI.Borders.customLineBottom(JBUI.CurrentTheme.Banner.INFO_BORDER_COLOR), JBUI.Borders.empty(6, 12)));

        // The guide is text Claude wrote: Swing would read a title that starts with <html> as HTML, and load its images.
        title.putClientProperty("html.disable", true);
        title.setHorizontalAlignment(SwingConstants.LEFT);
        title.setAutoHideOnDisable(false);
        title.setEnabled(chapter >= 0);
        JPanel links = new JPanel(new FlowLayout(FlowLayout.RIGHT, JBUI.scale(12), 0));
        links.setOpaque(false);
        links.add(viewed);
        if (chapter >= 0) {
            link(links, "‹ Chapter ", Guide.next(place.guide(), chapter, -1, place.shown()), "");
            link(links, "Chapter ", Guide.next(place.guide(), chapter, 1, place.shown()), " ›");
        }
        links.add(new ActionLink(Guide.SUMMARY.title(), (ActionListener) e -> ReviewToolWindow.openGuide(project, true)));
        JPanel line = new JPanel(new BorderLayout());
        line.setOpaque(false);
        line.add(title, BorderLayout.CENTER);
        line.add(links, BorderLayout.EAST);
        // A link only takes the clicks on its text: the rest of the line folds the banner too.
        if (chapter >= 0) line.addMouseListener(new MouseAdapter() {
            @Override
            public void mouseClicked(MouseEvent event) {
                toggle();
            }
        });
        add(line, BorderLayout.NORTH);

        text.setEditable(false);
        text.setOpaque(false);
        text.setBorder(JBUI.Borders.emptyTop(6));
        text.addHyperlinkListener(e -> {
            if (e.getEventType() == HyperlinkEvent.EventType.ACTIVATED) follow(e.getDescription());
        });
        Disposer.register(parent, text);
        scroll = new JBScrollPane(text) {
            private static final long serialVersionUID = 1L;

            // As high as its text at the width of the banner, up to a limit: a long chapter scrolls, rather than hides the code.
            @Override
            public Dimension getPreferredSize() {
                if (width > 0) text.setSize(width, Short.MAX_VALUE);
                return new Dimension(super.getPreferredSize().width, Math.min(text.getPreferredSize().height, JBUI.scale(240)));
            }
        };
        scroll.setBorder(JBUI.Borders.empty());
        scroll.setOpaque(false);
        scroll.getViewport().setOpaque(false);
        add(scroll, BorderLayout.CENTER);
        addComponentListener(new ComponentAdapter() {
            @Override
            public void componentResized(ComponentEvent event) {
                int inner = getWidth() - getInsets().left - getInsets().right;
                if (inner == width) return;
                width = inner;
                scroll.revalidate();
            }
        });
        update();
        ReviewService.get(project).listen(state -> update(), parent);
    }

    private void link(JPanel links, String before, int to, String after) {
        if (to < 0) return;
        links.add(new ActionLink(before + (to + 1) + after, (ActionListener) e -> open(Guide.files(place.guide(), to, place.shown()).get(0))));
    }

    private boolean unfolded() {
        return chapter >= 0 && place.unfolded().getOrDefault(chapter, Guide.files(place.guide(), chapter, place.shown()).indexOf(path) == 0);
    }

    private void toggle() {
        place.unfolded().put(chapter, !unfolded());
        update();
    }

    /** The text of the banner, as the last poll read what is Viewed; once the session is closed, it stays as it was. */
    private void update() {
        JsonObject session = ReviewService.get(project).state().session();
        boolean unfolded = unfolded();
        title.setText(unfolded ? Guide.heading(place.guide(), chapter) : Guide.line(place.guide(), path));
        if (chapter >= 0) title.setIcon(unfolded ? AllIcons.General.ArrowDown : AllIcons.General.ArrowRight);
        if (chapter >= 0 && (session != null || narrated == null)) {
            List<String> files = Guide.files(place.guide(), chapter, place.files());
            viewed.setText(files.stream().filter(file -> ReviewService.viewed(session, file)).count() + "/" + files.size() + " viewed");
            String markdown = Guide.narration(place.guide(), path, place.files(), file -> ReviewService.viewed(session, file));
            if (!markdown.equals(narrated)) {
                narrated = markdown;
                text.setText(ThreadView.html(project, markdown));
                text.setCaretPosition(0);
            }
        }
        scroll.setVisible(unfolded);
        revalidate();
        repaint();
    }

    /** A link to a file of the chapter, or one that Claude wrote in its body. */
    private void follow(String link) {
        if (link == null) return;
        if (!link.startsWith(Guide.LINK)) {
            if (link.startsWith("https://") || link.startsWith("http://")) BrowserUtil.browse(link);
            return;
        }
        List<String> files = Guide.files(place.guide(), chapter, place.files());
        for (int i = 0; i < files.size(); i++) {
            if (link.equals(Guide.LINK + i)) open(files.get(i));
        }
    }

    private void open(String file) {
        ReviewToolWindow.select(project, file);
        ReviewDiffAction.open(project, file);
    }
}
