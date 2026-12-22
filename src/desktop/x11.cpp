#include "backends.hpp"
#include "x11-errors.hpp"
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xrandr.h>
#include <X11/extensions/shape.h>
#include <sys/shm.h>

struct Desktop::Backends::XDisplayImpl final : XDisplay {
  Backends &owner;
  DesktopState &app;
  explicit XDisplayImpl(Backends &owner) : owner(owner), app(owner.state) {}
  Display *display{}, *video{};
  XImage *shared{};
  XShmSegmentInfo segment{};

  bool native(void) {
    int opcode, event, error;
    return !getenv("WAYLAND_DISPLAY") && g_strcmp0(getenv("XDG_SESSION_TYPE"), "wayland") != 0 &&
           !XQueryExtension(display, "XWAYLAND", &opcode, &event, &error);
  }
  void probe_x(Capabilities *caps) override {
    if (!getenv("DISPLAY"))
      return;
    display = XOpenDisplay(nullptr);
    x11::ErrorTrap trap(display);
    if (!display)
      return;
    int ev, err, a, b;
    XVisualInfo info;
    if (XMatchVisualInfo(display, DefaultScreen(display), 32, TrueColor, &info) &&
        XShapeQueryExtension(display, &ev, &err))
      offer(caps, "overlay", "x11");
    if (!native())
      return;
    offer(caps, "capture", "x11");
    if (XTestQueryExtension(display, &ev, &err, &a, &b))
      offer(caps, "input", "xtest");
  }
  bool geometry(Display *d, bool setup) {
    Window root = DefaultRootWindow(d);
    XWindowAttributes attrs;
    if (!XGetWindowAttributes(d, root, &attrs)) {
      fprintf(stderr, "Cannot get X11 root attributes\n");
      return false;
    }
    int x = 0, y = 0, w = attrs.width, h = attrs.height;
    const char *want = getenv("SDN_OUTPUT");
    char name[160] = "X11";
    int n = 0, major = 0, minor = 0;
    XRRMonitorInfo *m = NULL;
    if (XRRQueryVersion(d, &major, &minor) && (major > 1 || minor >= 5))
      m = XRRGetMonitors(d, root, True, &n);
    int chosen = -1;
    for (int i = 0; i < n; i++) {
      char *s = XGetAtomName(d, m[i].name);
      if (s && (want ? eq(want, s) : (chosen < 0 || m[i].primary))) {
        chosen = i;
        g_strlcpy(name, s, sizeof name);
        x = m[i].x;
        y = m[i].y;
        w = m[i].width;
        h = m[i].height;
      }
      XFree(s);
    }
    if (m)
      XRRFreeMonitors(m);
    // Xvfb may retain the default RandR size after setting a smaller root.
    if (n == 1 && x == 0 && y == 0) {
      w = MIN(w, attrs.width);
      h = MIN(h, attrs.height);
    }
    if ((want && chosen < 0) || x < 0 || y < 0 || w < 2 || h < 2 || x + w > attrs.width ||
        y + h > attrs.height)
      return false;
    bool single = n <= 1 && attrs.width == w && attrs.height == h;
    if (!setup)
      return name == app.name && app.w == w && app.h == h && app.x == x && app.y == y &&
             single == app.single;
    app.x = x;
    app.y = y;
    app.w = w;
    app.h = h;
    app.single = single;
    app.name = name;
    return true;
  }
  void drop_shm(void) {
    if (!shared)
      return;
    if (segment.shmaddr && segment.shmaddr != (char *)-1) {
      XShmDetach(video, &segment);
      shmdt(segment.shmaddr);
    }
    shared->data = NULL;
    XDestroyImage(shared);
    shared = NULL;
  }
  bool x_open_capture(void) override {
    x11::ErrorTrap inputTrap(display);
    if (!display || !native())
      throw UnsupportedBackend("capture", "Not a native X11 server");
    video = XOpenDisplay(nullptr);
    x11::ErrorTrap trap(video);
    if (!video)
      throw UnsupportedBackend("capture", "Cannot open X11 video connection");
    if (!geometry(video, true))
      throw UnsupportedBackend("capture", "Cannot map the requested X11 display");
    if (!XShmQueryExtension(video))
      return true;
    int screen = DefaultScreen(video);
    shared = XShmCreateImage(video, DefaultVisual(video, screen), DefaultDepth(video, screen), ZPixmap,
                             NULL, &segment, app.w, app.h);
    if (!shared)
      return true;
    segment.shmid = shmget(IPC_PRIVATE, (size_t)shared->bytes_per_line * app.h, IPC_CREAT | 0600);
    if (segment.shmid < 0) {
      drop_shm();
      return true;
    }
    segment.shmaddr = shared->data = (char *)shmat(segment.shmid, NULL, 0);
    trap.failed = false;
    bool ok = segment.shmaddr != (char *)-1 && XShmAttach(video, &segment);
    XSync(video, False);
    shmctl(segment.shmid, IPC_RMID, NULL);
    if (!ok || trap.failed)
      drop_shm();
    return true;
  }
  bool x_grab(Image *im) override {
    x11::ErrorTrap trap(video);
    if (!geometry(video, false))
      return false;
    Window root = DefaultRootWindow(video);
    im->at = now_ms();
    trap.failed = false;
    if (shared && (!XShmGetImage(video, root, shared, app.x, app.y, AllPlanes) || trap.failed))
      drop_shm();
    XImage *x = shared ? shared : XGetImage(video, root, app.x, app.y, app.w, app.h, AllPlanes, ZPixmap);
    if (!x)
      return false;
    if (x->bits_per_pixel == 32 && x->red_mask == 0xff0000 && x->blue_mask == 255 &&
        x->byte_order == LSBFirst) {
      im->w = app.w;
      im->h = app.h;
      im->stride = x->bytes_per_line;
      im->format = AV_PIX_FMT_BGR0;
      im->copy(x->data, (size_t)im->stride * im->h);
    }
    if (x != shared)
      XDestroyImage(x);
    return im->pixels != NULL;
  }
  bool x_open_input(void) override {
    x11::ErrorTrap trap(display);
    if (!display || !native() ||
        (app.capture != CaptureBackend::X11 &&
         (!app.single || DisplayWidth(display, 0) != app.w || DisplayHeight(display, 0) != app.h)))
      throw UnsupportedBackend("input", "XTEST cannot map the captured display");
    return true;
  }
  bool x_input(int type, int code, int a, int b) override {
    x11::ErrorTrap trap(display);
    if (app.capture == CaptureBackend::X11 && (type == MOVE || type == SCROLL || a) &&
        !geometry(display, false))
      return false;
    trap.failed = false;
    bool ok = true;
    if (type == MOVE)
      ok = XTestFakeMotionEvent(display, DefaultScreen(display), app.x + a, app.y + b, 0);
    if (type == KEY)
      ok = XTestFakeKeyEvent(display, code + 8, a, 0);
    if (type == BUTTON)
      ok = XTestFakeButtonEvent(display, code == 272 ? 1 : code == 273 ? 3 : 2, a, 0);
    if (type == SCROLL) {
      if (abs(a) > 120 || abs(b) > 120)
        return false;
      for (int i = 0; i < abs(a) + abs(b); i++) {
        int button = i < abs(a) ? (a > 0 ? 7 : 6) : (b > 0 ? 4 : 5);
        ok = ok && XTestFakeButtonEvent(display, button, True, 0) &&
             XTestFakeButtonEvent(display, button, False, 0);
      }
    }
    XSync(display, False);
    return ok && !trap.failed;
  }
  ~XDisplayImpl() override {
    x11::ErrorTrap videoTrap(video);
    drop_shm();
    if (video)
      XCloseDisplay(video);
    x11::ErrorTrap trap(display);
    if (display)
      XCloseDisplay(display);
  }
};
std::unique_ptr<Desktop::Backends::XDisplay> Desktop::Backends::makeXDisplay() {
  return std::make_unique<XDisplayImpl>(*this);
}
