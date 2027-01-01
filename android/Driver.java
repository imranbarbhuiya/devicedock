import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.SparseArray;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Runs in the emulator as the shell user, through app_process. It gives every copy of an app a display of its own with its
 * own input focus, and reads and drives each one. One process serves all sessions, because Android allows only one
 * UiAutomation at a time. Each connection carries one JSON request per line and gets one JSON answer per line.
 */
public final class Driver {
  /** Public, presentation, rotates with content, destroys content on removal, trusted, own group, always unlocked, no touch feedback, own focus. */
  private static final int DISPLAY_FLAGS = 1 | 1 << 3 | 1 << 6 | 1 << 8 | 1 << 10 | 1 << 11 | 1 << 12 | 1 << 13 | 1 << 14;

  private static final int IME_POLICY_HIDE = 2;
  private static final int INJECT_ASYNC = 0;
  private static final int INJECT_WAIT_FOR_FINISH = 2;
  private static final int MOVE_INTERVAL_MS = 10;
  private static final int MAX_TRIES = 5;

  /** Each call into the app waits for its main thread, so one brings the next 50 nodes in the order they are read. */
  private static final int PREFETCH =
      AccessibilityNodeInfo.FLAG_PREFETCH_DESCENDANTS_DEPTH_FIRST | AccessibilityNodeInfo.FLAG_PREFETCH_UNINTERRUPTIBLE;

  private static final Map<Integer, Screen> screens = new ConcurrentHashMap<>();
  private static Handler frames;
  private static DisplayManager displays;
  private static UiAutomation automation;
  private static Object input;
  private static Method inject;
  private static Method setDisplayId;

  public static void main(String[] arguments) throws Exception {
    Looper.prepareMainLooper();
    Class<?> activityThread = Class.forName("android.app.ActivityThread");
    Object thread = activityThread.getMethod("systemMain").invoke(null);
    Context context = new ShellContext((Context) activityThread.getMethod("getSystemContext").invoke(thread));

    Class<?> inputManager = Class.forName("android.hardware.input.InputManagerGlobal");
    input = inputManager.getMethod("getInstance").invoke(null);
    inject = inputManager.getMethod("injectInputEvent", InputEvent.class, int.class);
    setDisplayId = InputEvent.class.getMethod("setDisplayId", int.class);

    Constructor<DisplayManager> displayManager = DisplayManager.class.getDeclaredConstructor(Context.class);
    displayManager.setAccessible(true);
    displays = displayManager.newInstance(context);

    HandlerThread worker = new HandlerThread("devicedock");
    worker.start();
    frames = new Handler(worker.getLooper());
    automation = connectAutomation(worker.getLooper());

    LocalServerSocket server = new LocalServerSocket(arguments[0]);
    System.out.println("ready");
    System.out.flush();
    while (true) {
      LocalSocket socket = server.accept();
      new Thread(() -> serve(socket)).start();
    }
  }

  private static UiAutomation connectAutomation(Looper looper) throws Exception {
    Constructor<?> connection = Class.forName("android.app.UiAutomationConnection").getDeclaredConstructor();
    connection.setAccessible(true);
    Constructor<?> constructor =
        UiAutomation.class.getDeclaredConstructor(Looper.class, Class.forName("android.app.IUiAutomationConnection"));
    constructor.setAccessible(true);
    UiAutomation result = (UiAutomation) constructor.newInstance(looper, connection.newInstance());
    UiAutomation.class.getMethod("connect", int.class).invoke(result, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
    AccessibilityServiceInfo info = result.getServiceInfo();
    info.flags |=
        AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
            | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
            | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
    result.setServiceInfo(info);
    return result;
  }

  private static void serve(LocalSocket socket) {
    try (LocalSocket open = socket;
        BufferedReader reader =
            new BufferedReader(new InputStreamReader(open.getInputStream(), StandardCharsets.UTF_8));
        BufferedWriter writer =
            new BufferedWriter(new OutputStreamWriter(open.getOutputStream(), StandardCharsets.UTF_8))) {
      String line;
      while ((line = reader.readLine()) != null) {
        JSONObject answer = new JSONObject();
        try {
          answer.put("value", answer(new JSONObject(line)));
        } catch (Throwable error) {
          Throwable cause = error instanceof InvocationTargetException ? error.getCause() : error;
          // Those of the driver itself say all there is to know.
          if (!(cause instanceof IllegalStateException)) cause.printStackTrace();
          answer.put("error", cause.getMessage() == null ? cause.toString() : cause.getMessage());
        }
        writer.write(answer.toString());
        writer.write('\n');
        writer.flush();
      }
    } catch (Exception error) {
      // The client has gone.
    }
  }

  private static Object answer(JSONObject request) throws Exception {
    String command = request.getString("command");
    if (command.equals("open")) return open(request);
    Screen screen = screens.get(request.getInt("display"));
    if (screen == null) throw new IllegalStateException("The display of this session is gone");
    switch (command) {
      case "close":
        screens.remove(screen.id);
        screen.close();
        return true;
      case "tree":
        return ask(() -> screen.tree(request.optBoolean("all")));
      case "bounds":
        AccessibilityNodeInfo element = screen.find(request.getInt("ref"));
        return element == null ? JSONObject.NULL : bounds(element);
      case "gesture":
        return screen.gesture(request.getJSONArray("path"));
      case "key":
        return screen.key(request.getInt("code"), request.optInt("meta"));
      case "setText":
        return setText(screen.node(request.getInt("ref")), request.getString("text"));
      case "type":
        return screen.type(request.getString("text"));
      case "act":
        return screen.node(request.getInt("ref")).performAction(request.getInt("action"));
      case "idle":
        return screen.idle(request.getLong("quiet"), request.getLong("timeout"));
      case "screenshot":
        return screen.screenshot(request.getInt("width"), request.getInt("height"));
      default:
        throw new IllegalArgumentException("Unknown command " + command);
    }
  }

  private static int open(JSONObject request) throws Exception {
    Screen screen =
        new Screen(
            request.getString("name"), request.getInt("width"), request.getInt("height"), request.getInt("density"));
    screens.put(screen.id, screen);
    return screen.id;
  }

  private static void inject(InputEvent event, int display, int mode) throws Exception {
    setDisplayId.invoke(event, display);
    if (!(Boolean) inject.invoke(input, event, mode)) throw new IllegalStateException("Android refused the input");
  }

  private static JSONArray bounds(AccessibilityNodeInfo node) throws Exception {
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    return new JSONArray(new int[] {bounds.left, bounds.top, bounds.right, bounds.bottom});
  }

  private static boolean setText(AccessibilityNodeInfo node, String text) {
    Bundle bundle = new Bundle();
    bundle.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
    return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, bundle);
  }

  /**
   * Asks an app something that changes nothing. Android's client for this loses an answer now and then, and fails with a
   * NullPointerException of its own.
   */
  private static <Answer> Answer ask(Callable<Answer> question) throws Exception {
    for (int tries = 1; ; tries++) {
      try {
        return question.call();
      } catch (NullPointerException error) {
        if (tries == MAX_TRIES) throw error;
        Thread.sleep(20);
      }
    }
  }

  /** One session's display. */
  private static final class Screen {
    final int id;
    private final ImageReader reader;
    private final VirtualDisplay display;
    private final Map<AccessibilityNodeInfo, Integer> refs = new HashMap<>();
    private final Map<Integer, AccessibilityNodeInfo> nodes = new HashMap<>();
    private int lastRef;
    private Image latest;
    private volatile long lastFrame = SystemClock.uptimeMillis();

    Screen(String name, int width, int height, int density) throws Exception {
      reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
      reader.setOnImageAvailableListener(this::keepFrame, frames);
      display = displays.createVirtualDisplay(name, width, height, density, reader.getSurface(), DISPLAY_FLAGS);
      if (display == null) throw new IllegalStateException("Android made no display");
      id = display.getDisplay().getDisplayId();
      Object windows = Class.forName("android.view.WindowManagerGlobal").getMethod("getWindowManagerService").invoke(null);
      Class.forName("android.view.IWindowManager")
          .getMethod("setDisplayImePolicy", int.class, int.class)
          .invoke(windows, id, IME_POLICY_HIDE);
    }

    private synchronized void keepFrame(ImageReader source) {
      Image image = source.acquireLatestImage();
      if (image == null) return;
      if (latest != null) latest.close();
      latest = image;
      lastFrame = SystemClock.uptimeMillis();
    }

    synchronized void close() {
      display.release();
      reader.setOnImageAvailableListener(null, null);
      if (latest != null) latest.close();
      latest = null;
      reader.close();
    }

    boolean idle(long quiet, long timeout) throws InterruptedException {
      long deadline = SystemClock.uptimeMillis() + timeout;
      while (SystemClock.uptimeMillis() - lastFrame < quiet) {
        if (SystemClock.uptimeMillis() >= deadline) return false;
        Thread.sleep(10);
      }
      return true;
    }

    String screenshot(int width, int height) {
      Bitmap bitmap;
      synchronized (this) {
        if (latest == null) throw new IllegalStateException("The display has drawn nothing yet");
        Image.Plane plane = latest.getPlanes()[0];
        int rowPixels = plane.getRowStride() / plane.getPixelStride();
        bitmap = Bitmap.createBitmap(rowPixels, latest.getHeight(), Bitmap.Config.ARGB_8888);
        plane.getBuffer().rewind();
        bitmap.copyPixelsFromBuffer(plane.getBuffer());
        bitmap = Bitmap.createBitmap(bitmap, 0, 0, latest.getWidth(), latest.getHeight());
      }
      ByteArrayOutputStream png = new ByteArrayOutputStream();
      Bitmap.createScaledBitmap(bitmap, width, height, true).compress(Bitmap.CompressFormat.PNG, 100, png);
      return Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP);
    }

    /** Follows [x, y, milliseconds since the start] points with one finger. */
    boolean gesture(JSONArray path) throws Exception {
      long start = SystemClock.uptimeMillis();
      JSONArray first = path.getJSONArray(0);
      float x = (float) first.getDouble(0);
      float y = (float) first.getDouble(1);
      long at = 0;
      touch(MotionEvent.ACTION_DOWN, start, x, y, INJECT_WAIT_FOR_FINISH);
      for (int index = 1; index < path.length(); index++) {
        JSONArray point = path.getJSONArray(index);
        float nextX = (float) point.getDouble(0);
        float nextY = (float) point.getDouble(1);
        long nextAt = point.getLong(2);
        if (nextX != x || nextY != y) {
          for (long time = at + MOVE_INTERVAL_MS; time < nextAt; time += MOVE_INTERVAL_MS) {
            sleepUntil(start + time);
            float part = (float) (time - at) / (nextAt - at);
            touch(MotionEvent.ACTION_MOVE, start, x + (nextX - x) * part, y + (nextY - y) * part, INJECT_ASYNC);
          }
        }
        sleepUntil(start + nextAt);
        if (nextX != x || nextY != y) touch(MotionEvent.ACTION_MOVE, start, nextX, nextY, INJECT_ASYNC);
        x = nextX;
        y = nextY;
        at = nextAt;
      }
      touch(MotionEvent.ACTION_UP, start, x, y, INJECT_WAIT_FOR_FINISH);
      return true;
    }

    private void touch(int action, long start, float x, float y, int mode) throws Exception {
      MotionEvent event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, x, y, 0);
      event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
      inject(event, id, mode);
      event.recycle();
    }

    private static void sleepUntil(long uptime) throws InterruptedException {
      long left = uptime - SystemClock.uptimeMillis();
      if (left > 0) Thread.sleep(left);
    }

    boolean key(int code, int meta) throws Exception {
      long now = SystemClock.uptimeMillis();
      for (int action : new int[] {KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
        KeyEvent event = new KeyEvent(now, SystemClock.uptimeMillis(), action, code, 0, meta, -1, 0, 0, InputDevice.SOURCE_KEYBOARD);
        inject(event, id, INJECT_WAIT_FOR_FINISH);
      }
      return true;
    }

    /**
     * Adds characters one by one to whichever field has focus by then, as a code split over several fields needs. Injected
     * letter keys would be simpler, but Android drops some of them.
     */
    boolean type(String text) throws Exception {
      StringBuilder hidden = new StringBuilder();
      for (int offset = 0; offset < text.length(); ) {
        int point = text.codePointAt(offset);
        offset += Character.charCount(point);
        if (point == '\n' || point == '\t') {
          key(point == '\n' ? KeyEvent.KEYCODE_ENTER : KeyEvent.KEYCODE_TAB, 0);
          continue;
        }
        AccessibilityNodeInfo field = ask(this::focused);
        if (field == null) throw new IllegalStateException("No text field has focus");
        String current = field.isShowingHintText() || field.getText() == null ? "" : field.getText().toString();
        if (field.isPassword()) {
          // Its text reads as dots, so only what was typed here is known.
          if (current.length() != hidden.length()) {
            throw new IllegalStateException("This password field already has text: use fill()");
          }
          current = hidden.appendCodePoint(point).toString();
        } else {
          current += new String(Character.toChars(point));
        }
        if (!setText(field, current)) throw new IllegalStateException("The field took no text");
      }
      return true;
    }

    private AccessibilityNodeInfo focused() {
      for (AccessibilityWindowInfo window : windows()) {
        AccessibilityNodeInfo root = window.getRoot();
        AccessibilityNodeInfo field = root == null ? null : root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (field != null && field.isEditable()) return field;
      }
      return null;
    }

    AccessibilityNodeInfo node(int ref) throws Exception {
      AccessibilityNodeInfo node = find(ref);
      if (node == null) throw new IllegalStateException("The element is gone");
      return node;
    }

    /** Null when the element has gone. */
    synchronized AccessibilityNodeInfo find(int ref) throws Exception {
      AccessibilityNodeInfo node = nodes.get(ref);
      return node != null && ask(node::refresh) ? node : null;
    }

    private List<AccessibilityWindowInfo> windows() {
      SparseArray<List<AccessibilityWindowInfo>> all = automation.getWindowsOnAllDisplays();
      List<AccessibilityWindowInfo> own = all.get(id);
      return own == null ? Collections.emptyList() : own;
    }

    /**
     * The windows of the display, the front one first. An element keeps its ref for as long as it exists. Every node costs a
     * call into the app, so what is off screen is left out unless it is asked for.
     */
    synchronized JSONArray tree(boolean all) throws Exception {
      Set<AccessibilityNodeInfo> seen = new HashSet<>();
      JSONArray result = new JSONArray();
      for (AccessibilityWindowInfo window : windows()) {
        AccessibilityNodeInfo root = window.getRoot(PREFETCH);
        if (root == null) continue;
        JSONObject entry = new JSONObject();
        if (window.getTitle() != null) entry.put("title", window.getTitle().toString());
        entry.put("type", window.getType());
        entry.put("package", String.valueOf(root.getPackageName()));
        entry.put("root", describe(root, seen, all));
        result.put(entry);
      }
      if (all) {
        // Only now is it known which elements have gone.
        refs.keySet().retainAll(seen);
        nodes.keySet().retainAll(refs.values());
      }
      return result;
    }

    private JSONObject describe(AccessibilityNodeInfo node, Set<AccessibilityNodeInfo> seen, boolean all)
        throws Exception {
      Integer ref = refs.get(node);
      if (ref == null) {
        ref = ++lastRef;
        refs.put(node, ref);
      }
      nodes.put(ref, node);
      seen.add(node);

      JSONObject result = new JSONObject();
      JSONArray bounds = bounds(node);
      result.put("ref", ref);
      result.put("order", node.getDrawingOrder());
      result.put("bounds", bounds);
      put(result, "class", node.getClassName());
      put(result, "label", node.getContentDescription());
      put(result, node.isShowingHintText() ? "hint" : "text", node.getText());
      if (!result.has("hint")) put(result, "hint", node.getHintText());
      put(result, "id", node.getViewIdResourceName());
      put(result, "state", node.getStateDescription());
      put(result, "error", node.getError());
      put(result, "role", node.getExtras().getCharSequence("AccessibilityNodeInfo.roleDescription"));
      if (node.getRangeInfo() != null) result.put("range", node.getRangeInfo().getCurrent());
      flag(result, "visible", node.isVisibleToUser());
      flag(result, "important", node.isImportantForAccessibility());
      flag(result, "clickable", node.isClickable());
      flag(result, "longClickable", node.isLongClickable());
      flag(result, "checkable", node.isCheckable());
      flag(result, "checked", node.isChecked());
      flag(result, "selected", node.isSelected());
      flag(result, "disabled", !node.isEnabled());
      flag(result, "focused", node.isFocused());
      flag(result, "editable", node.isEditable());
      flag(result, "password", node.isPassword());
      flag(result, "scrollable", node.isScrollable());
      flag(result, "heading", node.isHeading());
      flag(result, "list", node.getCollectionInfo() != null);

      // A view without a size can hold others that show. One with a size that doesn't show can't.
      boolean isHidden = !node.isVisibleToUser() && bounds.getInt(2) > bounds.getInt(0) && bounds.getInt(3) > bounds.getInt(1);
      if (isHidden && !all) return result;
      JSONArray children = new JSONArray();
      for (int index = 0; index < node.getChildCount(); index++) {
        AccessibilityNodeInfo child = node.getChild(index, PREFETCH);
        if (child != null) children.put(describe(child, seen, all));
      }
      if (children.length() > 0) result.put("children", children);
      return result;
    }

    private static void put(JSONObject target, String name, CharSequence value) throws Exception {
      if (value != null && value.length() > 0) target.put(name, value.toString());
    }

    private static void flag(JSONObject target, String name, boolean value) throws Exception {
      if (value) target.put(name, true);
    }
  }

  /** The system accepts calls from this process only under the shell's package name. */
  private static final class ShellContext extends ContextWrapper {
    private static final String SHELL = "com.android.shell";

    ShellContext(Context base) {
      super(base);
    }

    @Override
    public String getPackageName() {
      return SHELL;
    }

    @Override
    public String getOpPackageName() {
      return SHELL;
    }

    @Override
    public int getDeviceId() {
      return Context.DEVICE_ID_DEFAULT;
    }

    @Override
    public AttributionSource getAttributionSource() {
      return new AttributionSource.Builder(2000).setPackageName(SHELL).build();
    }

    @Override
    public Context getApplicationContext() {
      return this;
    }
  }
}
