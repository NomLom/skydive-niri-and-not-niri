#pragma once
#include "sdn.h"
#include <functional>
#include <utility>
#include <stop_token>

class FileDescriptor {
  int fd{-1};

public:
  FileDescriptor() = default;
  explicit FileDescriptor(int fd) : fd(fd) {}
  FileDescriptor(const FileDescriptor &) = delete;
  FileDescriptor(FileDescriptor &&other) noexcept : fd(other.release()) {}
  FileDescriptor &operator=(FileDescriptor other) noexcept {
    std::swap(fd, other.fd);
    return *this;
  }
  ~FileDescriptor() {
    if (fd >= 0)
      ::close(fd);
  }
  int get() const { return fd; }
  int release() { return std::exchange(fd, -1); }
};

inline void offer(Capabilities *caps, const char *role, const char *name) {
  (*caps)[role].emplace_back(name);
}
struct Desktop::Backends {
  Desktop &desktop;
  DesktopState &state;
  std::stop_source captureStop;
  explicit Backends(Desktop &d) : desktop(d), state(d.state_) {}
  void availability();
  void revoke_access(const char *reason);
  struct Wayland {
    virtual ~Wayland() = default;
    virtual void probe_wayland(Capabilities *caps) = 0;
    virtual bool map_output(const char *name) = 0;
    virtual bool wl_open_capture(void) = 0;
    virtual bool wl_grab(Image *im) = 0;
    virtual bool wl_open_input(void) = 0;
    virtual bool wl_text(const char *s) = 0;
    virtual bool wl_input(int type, int code, int a, int b) = 0;
    virtual void wl_check(void) = 0;
  };
  struct WaylandImpl;
  std::unique_ptr<Wayland> makeWayland();
  std::unique_ptr<Wayland> wayland;
  struct XDisplay {
    virtual ~XDisplay() = default;
    virtual void probe_x(Capabilities *caps) = 0;
    virtual bool x_open_capture(void) = 0;
    virtual bool x_grab(Image *im) = 0;
    virtual bool x_open_input(void) = 0;
    virtual bool x_input(int type, int code, int a, int b) = 0;
  };
  struct XDisplayImpl;
  std::unique_ptr<XDisplay> makeXDisplay();
  std::unique_ptr<XDisplay> x11;
  struct Drm {
    virtual ~Drm() = default;
    virtual void probe_drm(Capabilities *caps) = 0;
    virtual bool kms_open(void) = 0;
    virtual bool kms_grab(Image *im) = 0;
  };
  struct DrmImpl;
  std::unique_ptr<Drm> makeDrm();
  std::unique_ptr<Drm> kms;
  struct Portal {
    virtual ~Portal() = default;
    virtual void probe_portal(Capabilities *caps) = 0;
    virtual bool portal_open(void) = 0;
    virtual bool portal_text(const char *s) = 0;
    virtual bool portal_input(int type, int code, int a, int b) = 0;
    virtual void portal_check(void) = 0;
  };
  struct PortalImpl;
  std::unique_ptr<Portal> makePortal();
  std::unique_ptr<Portal> portal;
  struct PipeWire {
    virtual ~PipeWire() = default;
    virtual bool pw_open_capture(int fd, uint32_t node) = 0;
    virtual bool pw_grab(Image *im) = 0;
    virtual void cursor_update(void) = 0;
    virtual void cursor_expect(int x, int y) = 0;
    virtual void cursor_cancel_expectation(void) = 0;
  };
  struct PipeWireImpl;
  std::unique_ptr<PipeWire> makePipeWire();
  std::unique_ptr<PipeWire> pipewire;
  struct Monitor {
    virtual ~Monitor() = default;
    virtual void probe_devices(Capabilities *caps) = 0;
    virtual bool local_active(void) = 0;
    virtual bool monitor_open(void) = 0;
    virtual void monitor_check(void) = 0;
  };
  struct MonitorImpl;
  std::unique_ptr<Monitor> makeMonitor();
  std::unique_ptr<Monitor> monitor;
  struct Input {
    virtual ~Input() = default;
    virtual bool input_open(void) = 0;
    virtual bool perform(const InputAction &action, double acquired) = 0;
    virtual void release_all(void) = 0;
    virtual bool button_held(void) = 0;
  };
  struct InputImpl;
  std::unique_ptr<Input> makeInput();
  std::unique_ptr<Input> input;
  struct Capture {
    virtual ~Capture() = default;
    virtual bool capture_open(void) = 0;
    virtual Frame capture() = 0;
  };
  struct CaptureImpl;
  std::unique_ptr<Capture> makeCapture();
  std::unique_ptr<Capture> capture;
};
