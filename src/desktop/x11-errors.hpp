#pragma once
#include <atomic>
#include <X11/Xlib.h>

// Xlib has a process-wide handler. Only intercept errors for the desktop
// connection in use on this thread. GDK handles errors on its own display.
namespace x11 {
inline thread_local Display *connection;
inline thread_local bool failed;
inline std::atomic<XErrorHandler> previous;

inline int handle_error(Display *display, XErrorEvent *event) {
  if (display == connection) {
    failed = true;
    return 0;
  }
  auto handler = previous.load();
  return handler ? handler(display, event) : 0;
}

// Opening a GDK X11 display replaces the handler installed at startup.
inline void install_error_handler() {
  auto handler = XSetErrorHandler(handle_error);
  if (handler != handle_error)
    previous = handler;
}
} // namespace x11
