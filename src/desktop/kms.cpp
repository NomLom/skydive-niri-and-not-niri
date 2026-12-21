#include "sdn.h"
#include <sys/ioctl.h>
#include <fcntl.h>
#include <xf86drm.h>
#include <xf86drmMode.h>
#include <drm_fourcc.h>
#include <sys/mman.h>
#include <linux/dma-buf.h>

static int card = -1;
static uint32_t crtc;
void probe_drm(Capabilities *caps) {
  for (int i = 0; i < 64; i++) {
    char path[64];
    snprintf(path, sizeof path, "/dev/dri/card%d", i);
    if (access(path, R_OK) == 0) {
      offer(caps, "capture", "drm");
      return;
    }
  }
}
static bool scan(bool init) {
  uint32_t found = 0;
  drmModeRes *res = drmModeGetResources(card);
  if (!res)
    return false;
  for (int i = 0; i < res->count_crtcs; i++) {
    drmModeCrtc *c = drmModeGetCrtc(card, res->crtcs[i]);
    if (c && c->mode_valid) {
      if (found) {
        drmModeFreeCrtc(c);
        found = 0;
        break;
      }
      if (init) {
        app.w = c->width;
        app.h = c->height;
        found = c->crtc_id;
      } else if (c->width == (unsigned)app.w && c->height == (unsigned)app.h)
        found = c->crtc_id;
      else {
        drmModeFreeCrtc(c);
        found = 0;
        break;
      }
    }
    drmModeFreeCrtc(c);
  }
  drmModeFreeResources(res);
  if (init)
    crtc = found;
  return found && found == crtc;
}
static uint32_t primary(void) {
  drmModePlaneRes *planes = drmModeGetPlaneResources(card);
  if (!planes)
    return 0;
  uint32_t fb = 0;
  bool ok = true;
  for (uint32_t i = 0; i < planes->count_planes && ok; i++) {
    drmModePlane *p = drmModeGetPlane(card, planes->planes[i]);
    if (!p) {
      ok = false;
      break;
    }
    if (p->crtc_id == crtc && p->fb_id) {
      drmModeObjectProperties *props = drmModeObjectGetProperties(card, p->plane_id, DRM_MODE_OBJECT_PLANE);
      int type = -1;
      bool identity = true;
      for (unsigned j = 0; props && j < props->count_props; j++) {
        drmModePropertyRes *pr = drmModeGetProperty(card, props->props[j]);
        if (!pr)
          continue;
        uint64_t v = props->prop_values[j];
        if (eq(pr->name, "type"))
          type = v;
        if (eq(pr->name, "rotation") && v != DRM_MODE_ROTATE_0)
          identity = false;
        if ((eq(pr->name, "SRC_X") || eq(pr->name, "SRC_Y") || eq(pr->name, "CRTC_X") ||
             eq(pr->name, "CRTC_Y")) &&
            v)
          identity = false;
        if ((eq(pr->name, "SRC_W") && v != (uint64_t)app.w << 16) ||
            (eq(pr->name, "SRC_H") && v != (uint64_t)app.h << 16) ||
            (eq(pr->name, "CRTC_W") && v != (uint64_t)app.w) ||
            (eq(pr->name, "CRTC_H") && v != (uint64_t)app.h))
          identity = false;
        drmModeFreeProperty(pr);
      }
      if (props)
        drmModeFreeObjectProperties(props);
      if (type == DRM_PLANE_TYPE_PRIMARY && identity && !fb)
        fb = p->fb_id;
      else if (type != DRM_PLANE_TYPE_CURSOR)
        ok = false;
    }
    drmModeFreePlane(p);
  }
  drmModeFreePlaneResources(planes);
  return ok ? fb : 0;
}
bool kms_grab(Image *im) {
  im->at = now_ms();
  if (!scan(false))
    return false;
  uint32_t id = primary();
  if (!id)
    return false;
  drmModeFB2 *f = drmModeGetFB2(card, id);
  if (!f)
    return false;
  int dma = -1;
  if (f->handles[0] && !f->handles[1] && !f->offsets[0] && f->width == (unsigned)app.w &&
      f->height == (unsigned)app.h && (f->flags & DRM_MODE_FB_MODIFIERS) &&
      f->modifier == DRM_FORMAT_MOD_LINEAR &&
      (f->pixel_format == DRM_FORMAT_XRGB8888 || f->pixel_format == DRM_FORMAT_ARGB8888) &&
      f->pitches[0] >= f->width * 4 && f->pitches[0] <= 65536 &&
      !drmPrimeHandleToFD(card, f->handles[0], DRM_CLOEXEC, &dma)) {
    size_t size = (size_t)f->pitches[0] * f->height;
    void *ptr = mmap(NULL, size, PROT_READ, MAP_SHARED, dma, 0);
    if (ptr != MAP_FAILED) {
      struct dma_buf_sync sync = {.flags = DMA_BUF_SYNC_START | DMA_BUF_SYNC_READ};
      if (!ioctl(dma, DMA_BUF_IOCTL_SYNC, &sync)) {
        im->w = app.w;
        im->h = app.h;
        im->stride = f->pitches[0];
        im->format = AV_PIX_FMT_BGR0;
        im->pixels = (uint8_t *)g_memdup2(ptr, size);
        sync.flags = DMA_BUF_SYNC_END | DMA_BUF_SYNC_READ;
        ioctl(dma, DMA_BUF_IOCTL_SYNC, &sync);
      }
      munmap(ptr, size);
    }
    close(dma);
  }
  for (int i = 0; i < 4; i++)
    if (f->handles[i]) {
      for (int j = i + 1; j < 4; j++)
        if (f->handles[i] == f->handles[j])
          f->handles[j] = 0;
      drmCloseBufferHandle(card, f->handles[i]);
    }
  drmModeFreeFB2(f);
  return im->pixels != NULL;
}
bool kms_open(void) {
  if (getenv("SDN_OUTPUT"))
    SDN_FAIL("DRM only supports one display without output selection");
  for (int i = 0; i < 64; i++) {
    char path[64];
    snprintf(path, sizeof path, "/dev/dri/card%d", i);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
      continue;
    drmModeRes *r = drmModeGetResources(fd);
    bool display = r && r->count_crtcs;
    if (r)
      drmModeFreeResources(r);
    if (!display) {
      close(fd);
      continue;
    }
    if (card >= 0) {
      close(fd);
      SDN_FAIL("Ambiguous DRM outputs");
    }
    card = fd;
  }
  if (card < 0 || drmSetClientCap(card, DRM_CLIENT_CAP_UNIVERSAL_PLANES, 1) || !scan(true))
    SDN_FAIL("DRM requires one accessible active output");
  app.single = true;
  snprintf(app.name, sizeof app.name, "crtc-%u", crtc);
  if (getenv("WAYLAND_DISPLAY") && (!map_output(NULL) || !app.single))
    SDN_FAIL("Cannot map DRM output");
  Image im = {0};
  if (!kms_grab(&im))
    SDN_FAIL("DRM requires a readable linear primary plane");
  g_free(im.pixels);
  return true;
}
void kms_close(void) {
  if (card >= 0)
    close(card);
  card = -1;
  crtc = 0;
}
