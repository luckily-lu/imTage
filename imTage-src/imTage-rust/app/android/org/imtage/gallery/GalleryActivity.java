package org.imtage.gallery;

import android.animation.ValueAnimator;
import android.app.NativeActivity;
import android.content.Context;
import android.content.res.Configuration;
import android.database.ContentObserver;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import org.json.JSONArray;
import org.json.JSONException;
import java.util.HashMap;
import java.util.HashSet;

public final class GalleryActivity extends NativeActivity {
    static { System.loadLibrary("imtage_app"); }
    private static native void nativeStart(String state);
    private static native String nativeSnapshot();
    private static native void nativeEvent(int event);
    private static native void nativeText(String key, String text, boolean ended);
    private static native void nativeInsets(int left, int top, int right, int bottom);
    private static native void nativePreferences(float fontScale, boolean reduced, boolean accessible);
    private static native void nativeBack(float progress, boolean right, boolean cancelled);
    private static native void nativeActivate(String key);

    private static final String NAVIGATION = "gallery.navigation";
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ContentObserver animationObserver = new ContentObserver(main) {
        @Override public void onChange(boolean selfChange) { preferences(); }
    };
    private AccessibilityManager accessibility;
    private final AccessibilityManager.AccessibilityStateChangeListener accessListener = enabled -> preferences();
    private FrameLayout semantics;
    private final HashMap<String, SemanticView> nodes = new HashMap<>();
    private EditorPanel panel;
    private EditText editor;
    private String editKey, original;
    private int[] lastBox;
    private int imeBottom;
    private int[] bars = new int[4];

    @Override protected void onCreate(Bundle state) {
        nativeStart(state == null ? "" : state.getString(NAVIGATION, ""));
        super.onCreate(state);
        accessibility = (AccessibilityManager)getSystemService(ACCESSIBILITY_SERVICE);
        accessibility.addAccessibilityStateChangeListener(accessListener);
        getContentResolver().registerContentObserver(Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, animationObserver);
        preferences();
        semantics = new FrameLayout(this);
        semantics.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        addContentView(semantics, new FrameLayout.LayoutParams(-1, -1));
        if (Build.VERSION.SDK_INT >= 34) Back34.register(this);
        else if (Build.VERSION.SDK_INT >= 33) Back33.register(this);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING);
            View decor = getWindow().getDecorView();
            decor.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                bars = new int[] {safe.left, safe.top, safe.right, safe.bottom};
                imeBottom = insets.getInsets(WindowInsets.Type.ime()).bottom;
                sendInsets();
                return view.onApplyWindowInsets(insets);
            });
            decor.requestApplyInsets();
        }
    }

    private void sendInsets() {
        nativeInsets(bars[0], bars[1], bars[2], Math.max(bars[3], imeBottom));
    }
    private void preferences() {
        nativePreferences(getResources().getConfiguration().fontScale,
                !ValueAnimator.areAnimatorsEnabled(), accessibility != null && accessibility.isEnabled());
    }
    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        preferences();
    }
    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString(NAVIGATION, nativeSnapshot());
    }
    @Override protected void onPause() {
        finishEditor(false);
        nativeEvent(1);
        super.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        preferences();
        nativeEvent(2);
    }
    @Override protected void onDestroy() {
        finishEditor(false);
        accessibility.removeAccessibilityStateChangeListener(accessListener);
        getContentResolver().unregisterContentObserver(animationObserver);
        super.onDestroy();
    }
    @Override public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= 10) nativeEvent(3);
    }
    @Override public void onLowMemory() { super.onLowMemory(); nativeEvent(3); }
    private void commitBack() {
        if (panel != null) finishEditor(true);
        else nativeEvent(4);
    }
    @Override public void onBackPressed() { commitBack(); }
    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (Build.VERSION.SDK_INT < 33 && event.getKeyCode() == KeyEvent.KEYCODE_BACK) {
            if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) commitBack();
            return true;
        }
        return super.dispatchKeyEvent(event);
    }
    // Keep API 33/34 classes out of methods loaded on older releases.
    private static class Back33 {
        static void register(GalleryActivity a) {
            a.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, a::commitBack);
        }
        static void editor(View v, Runnable cancel) {
            android.window.OnBackInvokedDispatcher dispatcher = v.findOnBackInvokedDispatcher();
            if (dispatcher != null) dispatcher.registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_OVERLAY, cancel::run);
        }
    }
    private static class Back34 {
        static void register(GalleryActivity a) {
            a.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, new android.window.OnBackAnimationCallback() {
                    private void progress(android.window.BackEvent e) {
                        if (a.panel == null) nativeBack(e.getProgress(), e.getSwipeEdge() == android.window.BackEvent.EDGE_RIGHT, false);
                    }
                    @Override public void onBackStarted(android.window.BackEvent e) { progress(e); }
                    @Override public void onBackProgressed(android.window.BackEvent e) { progress(e); }
                    @Override public void onBackCancelled() { nativeBack(0, false, true); }
                    @Override public void onBackInvoked() { a.commitBack(); }
                });
        }
    }

    // A focusable child window keeps the EditText's InputConnection independent of
    // NativeActivity's native input queue. Uncovered parts of the gallery remain interactive.
    private final class EditorPanel extends LinearLayout {
        EditorPanel(Context context) { super(context); }
        @Override public boolean dispatchKeyEventPreIme(KeyEvent e) {
            if (Build.VERSION.SDK_INT < 33 && e.getKeyCode() == KeyEvent.KEYCODE_BACK) {
                if (e.getAction() == KeyEvent.ACTION_UP && !e.isCanceled()) finishEditor(true);
                return true;
            }
            return super.dispatchKeyEventPreIme(e);
        }
        @Override public boolean dispatchTouchEvent(MotionEvent e) {
            if (e.getActionMasked() == MotionEvent.ACTION_OUTSIDE) {
                finishEditor(false);
                return false;
            }
            return super.dispatchTouchEvent(e);
        }
    }

    public void showEditor(String key, String label, String value, int x, int y, int w, int h) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            finishEditor(false);
            editKey = key;
            original = value;
            panel = new EditorPanel(this);
            panel.setGravity(Gravity.CENTER_VERTICAL);
            panel.setBackgroundColor(Color.WHITE);
            editor = new EditText(this);
            editor.setSingleLine(true);
            editor.setInputType(InputType.TYPE_CLASS_TEXT);
            editor.setTextSize(16);
            editor.setHint(label);
            editor.setContentDescription(label);
            editor.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
            editor.setText(value);
            editor.setSelection(editor.length());
            editor.addTextChangedListener(new TextWatcher() {
                public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                public void onTextChanged(CharSequence s, int start, int before, int count) {
                    if (key.equals(editKey)) nativeText(key, s.toString(), false);
                }
                public void afterTextChanged(Editable text) {}
            });
            editor.setOnEditorActionListener((view, action, event) -> {
                if (action == EditorInfo.IME_ACTION_DONE ||
                    (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN)) {
                    finishEditor(false);
                    return true;
                }
                return false;
            });
            panel.addView(editor, new LinearLayout.LayoutParams(0, -1, 1));
            Button cancel = new Button(this, null, android.R.attr.borderlessButtonStyle);
            cancel.setText("取消");
            cancel.setTextSize(14);
            cancel.setMinimumWidth(0);
            cancel.setMinWidth(0);
            cancel.setPadding(dp(4), 0, dp(4), 0);
            cancel.setOnClickListener(v -> finishEditor(true));
            panel.addView(cancel, new LinearLayout.LayoutParams(dp(52), -1));
            WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                    w, h, WindowManager.LayoutParams.TYPE_APPLICATION_PANEL,
                    WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
                    | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN, PixelFormat.TRANSLUCENT);
            lp.token = getWindow().getDecorView().getWindowToken();
            lp.gravity = Gravity.TOP | Gravity.LEFT;
            lp.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING;
            if (Build.VERSION.SDK_INT >= 30) lp.setFitInsetsTypes(0);
            position(lp, x, y, w, h);
            getWindowManager().addView(panel, lp);
            lastBox = new int[] {x, y, w, h};
            EditText field = editor;
            field.requestFocus();
            field.post(() -> {
                if (editor != field) return;
                if (Build.VERSION.SDK_INT >= 33) Back33.editor(field, () -> finishEditor(true));
                ((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).showSoftInput(field, InputMethodManager.SHOW_IMPLICIT);
                if (accessibility.isTouchExplorationEnabled())
                    field.performAccessibilityAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null);
            });
        });
    }
    private int dp(int n) { return Math.round(getResources().getDisplayMetrics().density * n); }
    private void position(WindowManager.LayoutParams lp, int x, int y, int w, int h) {
        View decor = getWindow().getDecorView();
        int[] origin = new int[2];
        decor.getLocationOnScreen(origin);
        lp.x = x + origin[0];
        lp.y = y + origin[1];
        lp.width = Math.max(1, w);
        lp.height = Math.max(1, h);
    }
    public void moveEditor(String key, int x, int y, int w, int h) {
        runOnUiThread(() -> {
            if (!key.equals(editKey) || lastBox == null) return;
            if (lastBox[0] == x && lastBox[1] == y && lastBox[2] == w && lastBox[3] == h) return;
            WindowManager.LayoutParams lp = (WindowManager.LayoutParams)panel.getLayoutParams();
            position(lp, x, y, w, h);
            getWindowManager().updateViewLayout(panel, lp);
            lastBox = new int[] {x, y, w, h};
        });
    }
    public void replaceEditorText(String key, String previous, String value) {
        runOnUiThread(() -> {
            // Keep the current composing region and caret for ordinary IME updates.
            // Apply an external change only while the editor still has that revision.
            if (key.equals(editKey) && previous.contentEquals(editor.getText())) {
                editor.setText(value);
                editor.setSelection(editor.length());
            }
        });
    }
    public void hideEditor(String key) {
        runOnUiThread(() -> { if (key.equals(editKey)) finishEditor(false); });
    }
    private void finishEditor(boolean cancel) {
        if (panel == null) return;
        String key = editKey;
        String value = cancel ? original : editor.getText().toString();
        EditorPanel old = panel;
        ((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(editor.getWindowToken(), 0);
        editKey = null;
        panel = null;
        editor = null;
        lastBox = null;
        getWindowManager().removeViewImmediate(old);
        nativeText(key, value, true);
        if (accessibility != null && accessibility.isTouchExplorationEnabled() && nodes.containsKey(key))
            nodes.get(key).performAccessibilityAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null);
    }

    private final class SemanticView extends View {
        final String key;
        SemanticView(String key) {
            super(GalleryActivity.this);
            this.key = key;
            setId(View.generateViewId());
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
            setOnClickListener(v -> nativeActivate(key));
        }
        @Override public CharSequence getAccessibilityClassName() {
            return isClickable() ? Button.class.getName() : android.widget.TextView.class.getName();
        }
        // Android services use performAccessibilityAction. Ordinary touches belong to the native surface.
        @Override public boolean onTouchEvent(MotionEvent event) { return false; }
    }
    public void accessibilityFrame(String json, String focus) {
        runOnUiThread(() -> {
            if (isDestroyed()) return;
            HashSet<String> visible = new HashSet<>();
            try {
                JSONArray rows = new JSONArray(json);
                int previous = View.NO_ID;
                for (int i = 0; i < rows.length(); ++i) {
                    JSONArray row = rows.getJSONArray(i);
                    String key = row.getString(0);
                    visible.add(key);
                    SemanticView v = nodes.get(key);
                    if (v == null) {
                        v = new SemanticView(key);
                        nodes.put(key, v);
                        semantics.addView(v);
                    }
                    String label = row.getString(1);
                    if (!label.contentEquals(v.getContentDescription() == null ? "" : v.getContentDescription()))
                        v.setContentDescription(label);
                    v.setSelected(row.getBoolean(2));
                    v.setClickable(row.getBoolean(3));
                    v.setFocusable(true);
                    if (v.getAccessibilityTraversalAfter() != previous) v.setAccessibilityTraversalAfter(previous);
                    previous = v.getId();
                    int x = row.getInt(4), y = row.getInt(5), w = row.getInt(6), h = row.getInt(7);
                    FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams)v.getLayoutParams();
                    if (lp.width != w || lp.height != h || lp.leftMargin != x || lp.topMargin != y) {
                        lp.gravity = Gravity.LEFT | Gravity.TOP;
                        lp.width = w; lp.height = h; lp.leftMargin = x; lp.topMargin = y;
                        v.setLayoutParams(lp);
                    }
                }
            } catch (JSONException ignored) { return; }
            nodes.entrySet().removeIf(entry -> {
                if (visible.contains(entry.getKey())) return false;
                semantics.removeView(entry.getValue());
                return true;
            });
            SemanticView target = nodes.get(focus);
            if (target != null && accessibility.isTouchExplorationEnabled())
                target.performAccessibilityAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null);
        });
    }
}
