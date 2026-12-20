#pragma once
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/shape.h>
#include <cairo-xlib.h>

static Display *xd;
static Window xwindow;
static cairo_surface_t *xsurface;
static int composited;

static void x11_regions(void) {
  XRectangle rects[2];
  int n = 0;
  Rect areas[] = {g_composer_rect, g_confirm_rect};
  for (int i = 0; i < 2; i++) {
    Rect r = areas[i];
    if (r.w > 0 && (!i || g_confirm_anim > 0.1))
      rects[n++] = (XRectangle){r.x, r.y, r.w, r.h};
  }
  XShapeCombineRectangles(xd, xwindow, ShapeInput, 0, 0, rects, n, ShapeSet, Unsorted);
}

static int x11_start(int x, int y) {
  xd = XOpenDisplay(NULL);
  if (!xd)
    return 1;
  int s = DefaultScreen(xd), a, b;
  XVisualInfo info;
  if (!XMatchVisualInfo(xd, s, 32, TrueColor, &info) || !XShapeQueryExtension(xd, &a, &b) ||
      !XShapeQueryVersion(xd, &a, &b) || (a == 1 && b < 1))
    return 1;
  Window root = RootWindow(xd, s);
  if (x < 0 || y < 0 || x + g_width > DisplayWidth(xd, s) || y + g_height > DisplayHeight(xd, s))
    return 1;
  XSetWindowAttributes attr = {
      .override_redirect = True,
      .border_pixel = 0,
      .background_pixel = 0,
      .colormap = XCreateColormap(xd, root, info.visual, AllocNone),
      .event_mask = PointerMotionMask | ButtonPressMask | ButtonReleaseMask | LeaveWindowMask |
                    KeyPressMask | StructureNotifyMask | VisibilityChangeMask,
  };
  xwindow =
      XCreateWindow(xd, root, x, y, g_width, g_height, 0, 32, InputOutput, info.visual,
                    CWOverrideRedirect | CWBorderPixel | CWBackPixel | CWColormap | CWEventMask, &attr);
  XStoreName(xd, xwindow, "sdn-controls");
  char atom[48];
  snprintf(atom, sizeof atom, "_NET_WM_CM_S%d", s);
  composited = XGetSelectionOwner(xd, XInternAtom(xd, atom, False)) != None;
  xsurface = cairo_xlib_surface_create(xd, xwindow, info.visual, g_width, g_height);
  g_buf_size = (size_t)g_width * g_height * 4;
  g_pixels = g_pixels_all = calloc(1, g_buf_size);
  if (!g_pixels || cairo_surface_status(xsurface) != CAIRO_STATUS_SUCCESS)
    return 1;
  x11_regions();
  XMapRaised(xd, xwindow);
  XSync(xd, False);
  wl_fd = ConnectionNumber(xd);
  return 0;
}

static void x11_draw(void) {
  cairo_surface_t *src = cairo_image_surface_create_for_data((unsigned char *)g_pixels, CAIRO_FORMAT_ARGB32,
                                                             g_width, g_height, g_width * 4);
  if (!composited) {
    // A bare X server has no alpha compositor. Trim the window to painted pixels.
    Pixmap pix = XCreatePixmap(xd, xwindow, g_width, g_height, 1);
    cairo_surface_t *mask =
        cairo_xlib_surface_create_for_bitmap(xd, pix, DefaultScreenOfDisplay(xd), g_width, g_height);
    cairo_t *m = cairo_create(mask);
    cairo_set_operator(m, CAIRO_OPERATOR_SOURCE);
    cairo_set_source_surface(m, src, 0, 0);
    cairo_paint(m);
    cairo_destroy(m);
    cairo_surface_flush(mask);
    XShapeCombineMask(xd, xwindow, ShapeBounding, 0, 0, pix, ShapeSet);
    cairo_surface_destroy(mask);
    XFreePixmap(xd, pix);
  }
  cairo_t *cr = cairo_create(xsurface);
  cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
  cairo_set_source_surface(cr, src, 0, 0);
  cairo_paint(cr);
  cairo_destroy(cr);
  cairo_surface_destroy(src);
  cairo_surface_flush(xsurface);
  XFlush(xd);
}

static void x11_events(void) {
  while (XPending(xd)) {
    XEvent e;
    XNextEvent(xd, &e);
    switch (e.type) {
    case MotionNotify:
      g_mouse_x = e.xmotion.x;
      g_mouse_y = e.xmotion.y;
      break;
    case LeaveNotify:
      g_mouse_x = g_mouse_y = -1;
      break;
    case ButtonPress:
      if (e.xbutton.button == Button1) {
        g_mouse_down = 1;
        if (pt_in(e.xbutton.x, e.xbutton.y, g_composer_rect) &&
            !pt_in(e.xbutton.x, e.xbutton.y, g_btn_mic) && !pt_in(e.xbutton.x, e.xbutton.y, g_btn_close))
          XSetInputFocus(xd, xwindow, RevertToPointerRoot, e.xbutton.time);
      }
      break;
    case ButtonRelease:
      if (g_mouse_down && e.xbutton.button == Button1) {
        g_mouse_down = 0;
        g_mouse_clicked = 1;
        g_click_x = e.xbutton.x;
        g_click_y = e.xbutton.y;
      }
      break;
    case KeyPress:
      if (e.xkey.keycode >= 8)
        handle_ui_key(e.xkey.keycode - 8);
      break;
    case VisibilityNotify:
      if (e.xvisibility.state == VisibilityFullyObscured && g_phase == STATE_CONFIRM) {
        g_phase = STATE_LISTENING;
        puts("ui_confirm_cancel");
        fflush(stdout);
      }
      break;
    case DestroyNotify:
    case UnmapNotify:
      g_running = 0;
      break;
    }
  }
}
