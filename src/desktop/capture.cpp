#include "sdn.h"
extern "C" {
#include <libswscale/swscale.h>
}
#include <x264.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>

static bool (*grab)(Image *);
static x264_t *encoder;
static x264_picture_t pic;
static struct SwsContext *scale;
static int64_t pts;

static bool encode(Frame &frame, Image *im) {
  if (!im->pixels || im->w <= 0 || im->h <= 0 || im->w > 16384 || im->h > 16384 || !isfinite(im->at))
    return false;
  scale = sws_getCachedContext(scale, im->w, im->h, im->format, app.video_w, app.video_h,
                               AV_PIX_FMT_YUV420P, SWS_FAST_BILINEAR, NULL, NULL, NULL);
  const uint8_t *src[] = {im->pixels, NULL, NULL, NULL};
  int strides[] = {im->stride, 0, 0, 0};
  if (!scale || sws_scale(scale, src, strides, 0, im->h, pic.img.plane, pic.img.i_stride) != app.video_h)
    return false;
  x264_nal_t *nal;
  int count = 0;
  x264_picture_t out;
  pic.i_pts = pts++;
  pic.i_type = X264_TYPE_IDR;
  int len = x264_encoder_encode(encoder, &nal, &count, &pic, &out);
  if (len <= 0 || len > 16 * 1024 * 1024 || count <= 0)
    return false;
  auto start = reinterpret_cast<std::byte *>(nal[0].p_payload);
  frame.bytes.assign(start, start + len);
  frame.at = im->at;
  frame.ntp = ntp_ms() - llround(now_ms() - im->at);
  return true;
}
Frame capture() {
  Image im{};
  Frame frame{};
  bool ok = grab(&im);
  std::unique_ptr<uint8_t, decltype(&g_free)> owner(im.pixels, g_free);
  check(ok && encode(frame, &im), "No valid frame from selected output");
  return frame;
}
bool capture_open(void) {
  if (eq(app.capture, "pipewire")) {
    if (!portal_open())
      return false;
    grab = pw_grab;
  } else if (eq(app.capture, "x11")) {
    if (!x_open_capture())
      return false;
    grab = x_grab;
  } else if (eq(app.capture, "drm")) {
    if (!kms_open())
      return false;
    grab = kms_grab;
  } else if (eq(app.capture, "ext-image-copy") || eq(app.capture, "wlr-screencopy")) {
    if (!wl_open_capture())
      return false;
    grab = wl_grab;
  } else
    SDN_FAIL("Unknown capture backend");
  if (app.w < 2 || app.h < 2 || app.w > 16384 || app.h > 16384)
    SDN_FAIL("Invalid display dimensions");
  double factor = MIN(1280. / app.w, 1280. / app.h);
  app.video_w = MAX(2, 2 * (int)round(app.w * factor / 2));
  app.video_h = MAX(2, 2 * (int)round(app.h * factor / 2));
  x264_param_t p;
  x264_param_default_preset(&p, "ultrafast", "zerolatency");
  p.i_width = app.video_w;
  p.i_height = app.video_h;
  p.i_csp = X264_CSP_I420;
  p.i_threads = 1;
  p.i_keyint_max = 1;
  p.b_repeat_headers = 1;
  p.b_annexb = 1;
  p.rc.i_rc_method = X264_RC_CRF;
  p.rc.f_rf_constant = 28;
  p.i_log_level = X264_LOG_ERROR;
  x264_param_apply_profile(&p, "baseline");
  encoder = x264_encoder_open(&p);
  if (!encoder || x264_picture_alloc(&pic, X264_CSP_I420, app.video_w, app.video_h) < 0)
    SDN_FAIL("Cannot initialize H.264");
  return true;
}
void capture_close() {
  if (encoder) {
    x264_encoder_close(encoder);
    x264_picture_clean(&pic);
  }
  sws_freeContext(scale);
  encoder = nullptr;
  pic = {};
  scale = nullptr;
  pts = 0;
  pw_finish();
  kms_close();
}
