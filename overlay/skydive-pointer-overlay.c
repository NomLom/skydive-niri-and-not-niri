#define _GNU_SOURCE
#include "pointer_sprite.h"

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

/* Wayland object IDs (strictly sequential!) */
#define ID_DISPLAY       1
#define ID_REGISTRY      2
#define ID_CALLBACK      3
#define ID_COMPOSITOR    4
#define ID_SHM           5
#define ID_LAYER_SHELL   6
#define ID_SEAT          7
#define ID_POINTER       8
#define ID_SURFACE       9
#define ID_REGION        10
#define ID_LAYER_SURFACE 11
#define ID_SHM_POOL      12
#define ID_BUFFER        13

static int wl_fd = -1;
static uint32_t g_compositor = 0, g_shm = 0, g_layer_shell = 0, g_seat = 0, g_vkb_mgr = 0;
static uint32_t g_vkb_mgr_id = 0;
static uint32_t g_next_id = 14;
static uint32_t g_sync_wait_id = 0;
static int g_sync_done = 0;
static int g_width = 1920, g_height = 1200;
static int g_configured = 0;
static int g_probe_active = 0;
static int g_has_real_pos = 0;
static int g_real_x = 0, g_real_y = 0;
static uint32_t *g_pixels = NULL;
static size_t g_buf_size = 0;

static int wl_send(const void *buf, size_t len, int fd) {
    struct msghdr msg = {0};
    struct iovec iov = { .iov_base = (void *)buf, .iov_len = len };
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    char cbuf[CMSG_SPACE(sizeof(int))];
    if (fd >= 0) {
        msg.msg_control = cbuf;
        msg.msg_controllen = sizeof(cbuf);
        struct cmsghdr *cm = CMSG_FIRSTHDR(&msg);
        cm->cmsg_level = SOL_SOCKET;
        cm->cmsg_type = SCM_RIGHTS;
        cm->cmsg_len = CMSG_LEN(sizeof(int));
        memcpy(CMSG_DATA(cm), &fd, sizeof(int));
    }
    return sendmsg(wl_fd, &msg, MSG_NOSIGNAL) == (ssize_t)len ? 0 : -1;
}

static int wl_req(uint32_t id, uint16_t op, const uint32_t *args, size_t n, int fd) {
    uint32_t data[32];
    data[0] = id;
    data[1] = ((uint32_t)(8 + n * 4) << 16) | op;
    if (n) memcpy(data + 2, args, n * 4);
    return wl_send(data, 8 + n * 4, fd);
}

static int wl_bind(uint32_t name, const char *iface, uint32_t version, uint32_t new_id) {
    unsigned char data[128] = {0};
    uint32_t slen = (uint32_t)strlen(iface) + 1;
    uint32_t padded = (slen + 3) & ~3u;
    uint32_t total = 8 + 4 + 4 + padded + 4 + 4;
    uint32_t reg = ID_REGISTRY;
    uint32_t hdr = (total << 16) | 0; /* wl_registry.bind = op 0 */
    memcpy(data + 0, &reg, 4);
    memcpy(data + 4, &hdr, 4);
    memcpy(data + 8, &name, 4);
    memcpy(data + 12, &slen, 4);
    memcpy(data + 16, iface, slen);
    memcpy(data + 16 + padded, &version, 4);
    memcpy(data + 20 + padded, &new_id, 4);
    return wl_send(data, total, -1);
}

static int wl_connect(void) {
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    const char *disp = getenv("WAYLAND_DISPLAY");
    if (!runtime || !disp) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/%s", runtime, disp);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static void wl_process_events(void) {
    static unsigned char buf[8192];
    static size_t used = 0;
    ssize_t n = recv(wl_fd, buf + used, sizeof(buf) - used, MSG_DONTWAIT);
    if (n > 0) used += (size_t)n;
    size_t off = 0;
    while (used - off >= 8) {
        uint32_t obj, hdr;
        memcpy(&obj, buf + off, 4);
        memcpy(&hdr, buf + off + 4, 4);
        uint16_t op = hdr & 0xffff;
        uint16_t sz = hdr >> 16;
        if (sz < 8 || used - off < sz) break;
        const uint32_t *args = (const uint32_t *)(buf + off + 8);
        if (obj == ID_DISPLAY && op == 0 && sz >= 16) {
            fprintf(stderr, "wl_display.error obj=%u code=%u msg=%s\n", args[0], args[1], (const char *)(buf + off + 20));
        } else if (obj == ID_REGISTRY && op == 0 && sz >= 20) {
            uint32_t name = args[0];
            uint32_t slen = args[1];
            const char *iface = (const char *)(buf + off + 16);
            if (slen > 0 && slen < 128) {
                if (strcmp(iface, "wl_compositor") == 0) g_compositor = name;
                else if (strcmp(iface, "wl_shm") == 0) g_shm = name;
                else if (strcmp(iface, "zwlr_layer_shell_v1") == 0) g_layer_shell = name;
                else if (strcmp(iface, "wl_seat") == 0 && !g_seat) g_seat = name;
                else if (strcmp(iface, "zwp_virtual_keyboard_manager_v1") == 0 && !g_vkb_mgr) g_vkb_mgr = name;
            }
        } else if (g_sync_wait_id && obj == g_sync_wait_id && op == 0) {
            g_sync_done = 1;
        } else if (obj == ID_POINTER && ((op == 0 && sz >= 24) || (op == 2 && sz >= 20))) {
            /* wl_pointer.enter (op 0): serial, surface, fixed sx, fixed sy
             * wl_pointer.motion (op 2): time, fixed sx, fixed sy */
            int32_t fx = (op == 0) ? (int32_t)args[2] : (int32_t)args[1];
            int32_t fy = (op == 0) ? (int32_t)args[3] : (int32_t)args[2];
            g_real_x = fx >> 8;
            g_real_y = fy >> 8;
            g_has_real_pos = 1;
            if (g_probe_active) {
                /* Restore click-through input region immediately */
                uint32_t r = g_next_id++;
                wl_req(ID_COMPOSITOR, 1, &r, 1, -1); /* create_region (empty) */
                wl_req(ID_SURFACE, 5, &r, 1, -1);    /* set_input_region(empty) */
                wl_req(r, 0, NULL, 0, -1);           /* destroy */
                wl_req(ID_SURFACE, 6, NULL, 0, -1);  /* commit */
                g_probe_active = 0;
                printf("pos %d %d\n", g_real_x, g_real_y);
                fflush(stdout);
            }
        } else if (obj == ID_LAYER_SURFACE && op == 0 && sz >= 20) {
            /* zwlr_layer_surface_v1.configure(serial, width, height) */
            uint32_t serial = args[0];
            if (args[1] > 0) g_width = (int)args[1];
            if (args[2] > 0) g_height = (int)args[2];
            wl_req(ID_LAYER_SURFACE, 6, &serial, 1, -1); /* ack_configure = op 6 */
            g_configured = 1;
        }
        off += sz;
    }
    if (off > 0) {
        memmove(buf, buf + off, used - off);
        used -= off;
    }
}

static uint32_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)(ts.tv_sec * 1000u + ts.tv_nsec / 1000000u);
}

static void wl_roundtrip_sync(void) {
    uint32_t cb = g_next_id++;
    g_sync_wait_id = cb;
    g_sync_done = 0;
    wl_req(ID_DISPLAY, 0, &cb, 1, -1); /* wl_display.sync */
    for (int i = 0; i < 40 && !g_sync_done; i++) {
        struct pollfd p = { .fd = wl_fd, .events = POLLIN };
        if (poll(&p, 1, 10) > 0 && (p.revents & POLLIN)) {
            wl_process_events();
        }
    }
    g_sync_wait_id = 0;
}

static int wl_type_utf8(const unsigned char *s, size_t len) {
    if (!g_vkb_mgr_id || !g_seat) return -1;
    uint32_t cps[2048];
    size_t ncp = 0;
    size_t i = 0;
    while (i < len && ncp < 2048) {
        unsigned char c = s[i];
        uint32_t cp = 0;
        if (c < 0x80) {
            cp = c;
            i += 1;
        } else if ((c & 0xE0) == 0xC0 && i + 1 < len) {
            cp = ((uint32_t)(c & 0x1F) << 6) | (s[i + 1] & 0x3F);
            i += 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < len) {
            cp = ((uint32_t)(c & 0x0F) << 12) | ((uint32_t)(s[i + 1] & 0x3F) << 6) | (s[i + 2] & 0x3F);
            i += 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < len) {
            cp = ((uint32_t)(c & 0x07) << 18) | ((uint32_t)(s[i + 1] & 0x3F) << 12) |
                 ((uint32_t)(s[i + 2] & 0x3F) << 6) | (s[i + 3] & 0x3F);
            i += 4;
        } else {
            i += 1;
            continue;
        }
        if (cp == '\n' || cp == '\r' || cp == '\t' || cp == 0x08 || cp >= 0x20) {
            cps[ncp++] = cp;
        }
    }
    if (ncp == 0) return 0;

    /* Only use pure printable evdev keycodes (no ESC=1, BACKSPACE=14, TAB=15, ENTER=28,
     * CTRL=29, SHIFT=42/54, ALT=56, CAPS=58, SUPER=125) so compositors, IMEs (fcitx5),
     * and Chromium/Electron never misinterpret a custom Unicode key as Backspace/Esc/Modifier. */
    static const uint32_t SAFE_EVDEV[47] = {
        2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
        16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
        30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41,
        43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53
    };

    size_t pos = 0;
    while (pos < ncp) {
        uint32_t uniq[47];
        size_t nuniq = 0;
        size_t batch_end = pos;
        while (batch_end < ncp) {
            uint32_t cp = cps[batch_end];
            int found = 0;
            for (size_t u = 0; u < nuniq; u++) {
                if (uniq[u] == cp) { found = 1; break; }
            }
            if (!found) {
                if (nuniq >= 47) break;
                uniq[nuniq++] = cp;
            }
            batch_end++;
        }

        char km[8192];
        size_t klen = 0;
        klen += (size_t)snprintf(km + klen, sizeof(km) - klen,
            "xkb_keymap {\n"
            "xkb_keycodes \"(unnamed)\" {\n"
            "  minimum = 8;\n"
            "  maximum = 255;\n");
        for (size_t u = 0; u < nuniq; u++) {
            klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "  <K%zu> = %u;\n", u + 1, SAFE_EVDEV[u] + 8u);
        }
        klen += (size_t)snprintf(km + klen, sizeof(km) - klen,
            "};\n"
            "xkb_types \"(unnamed)\" { include \"complete\" };\n"
            "xkb_compatibility \"(unnamed)\" { include \"complete\" };\n"
            "xkb_symbols \"(unnamed)\" {\n");
        for (size_t u = 0; u < nuniq; u++) {
            uint32_t cp = uniq[u];
            if (cp == '\n' || cp == '\r') {
                klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "  key <K%zu> { [ Return ] };\n", u + 1);
            } else if (cp == '\t') {
                klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "  key <K%zu> { [ Tab ] };\n", u + 1);
            } else if (cp == ' ') {
                klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "  key <K%zu> { [ space ] };\n", u + 1);
            } else if (cp == 0x08) {
                klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "  key <K%zu> { [ BackSpace ] };\n", u + 1);
            } else {
                klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "  key <K%zu> { [ U%04X ] };\n", u + 1, cp);
            }
        }
        klen += (size_t)snprintf(km + klen, sizeof(km) - klen, "};\n};\n");
        size_t km_total = klen + 1; /* include NUL */

        int kmfd = memfd_create("skydive-keymap", MFD_CLOEXEC);
        if (kmfd < 0) return -1;
        if (write(kmfd, km, km_total) != (ssize_t)km_total) {
            close(kmfd);
            return -1;
        }
        lseek(kmfd, 0, SEEK_SET);

        uint32_t vkb_id = g_next_id++;
        uint32_t create_args[] = { ID_SEAT, vkb_id };
        wl_req(g_vkb_mgr_id, 0, create_args, 2, -1); /* create_virtual_keyboard */
        uint32_t km_args[] = { 1, (uint32_t)km_total };
        wl_req(vkb_id, 0, km_args, 2, kmfd); /* keymap(XKB_V1, fd, size) */
        close(kmfd);
        uint32_t mod_args[] = { 0, 0, 0, 0 };
        wl_req(vkb_id, 2, mod_args, 4, -1); /* modifiers(0,0,0,0) */
        wl_roundtrip_sync();
        usleep(3000);

        for (size_t j = pos; j < batch_end; j++) {
            uint32_t cp = cps[j];
            uint32_t kc = SAFE_EVDEV[0];
            for (size_t u = 0; u < nuniq; u++) {
                if (uniq[u] == cp) { kc = SAFE_EVDEV[u]; break; }
            }
            uint32_t t = now_ms();
            uint32_t down_args[] = { t, kc, 1 };
            wl_req(vkb_id, 1, down_args, 3, -1); /* key down */
            usleep(2000);
            uint32_t up_args[] = { now_ms(), kc, 0 };
            wl_req(vkb_id, 1, up_args, 3, -1);   /* key up */
            usleep(2000);
        }

        wl_roundtrip_sync();
        usleep(3000);
        wl_req(vkb_id, 3, NULL, 0, -1); /* destroy */
        pos = batch_end;
    }
    return 0;
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Exact spring physics from nakasyou/wayluse (wayluse.c) */
static void overlay_spring(double *position, double *velocity, double target, double dt) {
    const double omega = 28.2842712474619, damping = 0.6;
    double wd = omega * 0.8, decay = exp(-damping * omega * dt);
    double co = cos(wd * dt), si = sin(wd * dt);
    double x = *position - target, v = *velocity;
    double k = (v + damping * omega * x) / wd;
    *position = target + decay * (x * co + k * si);
    *velocity = decay * (v * co - (damping * omega * k + wd * x) * si);
}

static double wrap_angle(double a) {
    while (a > M_PI) a -= 2.0 * M_PI;
    while (a < -M_PI) a += 2.0 * M_PI;
    return a;
}

static void draw_ring(uint32_t *b, int bw, int bh, int cx, int cy, float radius, float alpha, uint32_t col) {
    int r = (int)ceilf(radius + 3.0f);
    for (int dy = -r; dy <= r; dy++) {
        int y = cy + dy;
        if (y < 0 || y >= bh) continue;
        for (int dx = -r; dx <= r; dx++) {
            int x = cx + dx;
            if (x < 0 || x >= bw) continue;
            float dist = fabsf(sqrtf((float)(dx * dx + dy * dy)) - radius);
            if (dist < 2.2f) {
                float a = alpha * (1.0f - dist / 2.2f);
                if (a <= 0.0f) continue;
                int sa = (int)(a * 255.0f);
                if (sa > 255) sa = 255;
                int inv = 255 - sa;
                uint32_t d = b[y * bw + x];
                int oa = sa + (((d >> 24) & 0xff) * inv >> 8);
                int rr = ((((col >> 16) & 0xff) * sa) + (((d >> 16) & 0xff) * inv)) >> 8;
                int gg = ((((col >> 8) & 0xff) * sa) + (((d >> 8) & 0xff) * inv)) >> 8;
                int bb = (((col & 0xff) * sa) + ((d & 0xff) * inv)) >> 8;
                b[y * bw + x] = ((uint32_t)oa << 24) | ((uint32_t)rr << 16) | ((uint32_t)gg << 8) | (uint32_t)bb;
            }
        }
    }
}

static void draw_rect_alpha(uint32_t *b, int bw, int bh, int rx, int ry, int rw, int rh, uint32_t col, float alpha) {
    int sa = (int)(alpha * 255.0f);
    if (sa <= 0) return;
    if (sa > 255) sa = 255;
    int inv = 255 - sa;
    int x0 = rx < 0 ? 0 : rx, y0 = ry < 0 ? 0 : ry;
    int x1 = rx + rw > bw ? bw : rx + rw, y1 = ry + rh > bh ? bh : ry + rh;
    for (int y = y0; y < y1; y++) {
        for (int x = x0; x < x1; x++) {
            uint32_t d = b[y * bw + x];
            int oa = sa + (((d >> 24) & 0xff) * inv >> 8);
            int rr = ((((col >> 16) & 0xff) * sa) + (((d >> 16) & 0xff) * inv)) >> 8;
            int gg = ((((col >> 8) & 0xff) * sa) + (((d >> 8) & 0xff) * inv)) >> 8;
            int bb = (((col & 0xff) * sa) + ((d & 0xff) * inv)) >> 8;
            b[y * bw + x] = ((uint32_t)oa << 24) | ((uint32_t)rr << 16) | ((uint32_t)gg << 8) | (uint32_t)bb;
        }
    }
}

/* Minimal 5x7 ASCII bitmap font (32..126) for crisp overlay labels */
static const uint8_t FONT5X7[95][5] = {
    {0x00,0x00,0x00,0x00,0x00},{0x00,0x00,0x5f,0x00,0x00},{0x00,0x07,0x00,0x07,0x00},{0x14,0x7f,0x14,0x7f,0x14},
    {0x24,0x2a,0x7f,0x2a,0x12},{0x23,0x13,0x08,0x64,0x62},{0x36,0x49,0x55,0x22,0x50},{0x00,0x05,0x03,0x00,0x00},
    {0x00,0x1c,0x22,0x41,0x00},{0x00,0x41,0x22,0x1c,0x00},{0x14,0x08,0x3e,0x08,0x14},{0x08,0x08,0x3e,0x08,0x08},
    {0x00,0x50,0x30,0x00,0x00},{0x08,0x08,0x08,0x08,0x08},{0x00,0x60,0x60,0x00,0x00},{0x20,0x10,0x08,0x04,0x02},
    {0x3e,0x51,0x49,0x45,0x3e},{0x00,0x42,0x7f,0x40,0x00},{0x42,0x61,0x51,0x49,0x46},{0x21,0x41,0x45,0x4b,0x31},
    {0x18,0x14,0x12,0x7f,0x10},{0x27,0x45,0x45,0x45,0x39},{0x3c,0x4a,0x49,0x49,0x30},{0x01,0x71,0x09,0x05,0x03},
    {0x36,0x49,0x49,0x49,0x36},{0x06,0x49,0x49,0x29,0x1e},{0x00,0x36,0x36,0x00,0x00},{0x00,0x56,0x36,0x00,0x00},
    {0x08,0x14,0x22,0x41,0x00},{0x14,0x14,0x14,0x14,0x14},{0x00,0x41,0x22,0x14,0x08},{0x02,0x01,0x51,0x09,0x06},
    {0x32,0x49,0x79,0x41,0x3e},{0x7e,0x11,0x11,0x11,0x7e},{0x7f,0x49,0x49,0x49,0x36},{0x3e,0x41,0x41,0x41,0x22},
    {0x7f,0x41,0x41,0x22,0x1c},{0x7f,0x49,0x49,0x49,0x41},{0x7f,0x09,0x09,0x09,0x01},{0x3e,0x41,0x49,0x49,0x7a},
    {0x7f,0x08,0x08,0x08,0x7f},{0x00,0x41,0x7f,0x41,0x00},{0x20,0x40,0x41,0x3f,0x01},{0x7f,0x08,0x14,0x22,0x41},
    {0x7f,0x40,0x40,0x40,0x40},{0x7f,0x02,0x0c,0x02,0x7f},{0x7f,0x04,0x08,0x10,0x7f},{0x3e,0x41,0x41,0x41,0x3e},
    {0x7f,0x09,0x09,0x09,0x06},{0x3e,0x41,0x51,0x21,0x5e},{0x7f,0x09,0x19,0x29,0x46},{0x46,0x49,0x49,0x49,0x31},
    {0x01,0x01,0x7f,0x01,0x01},{0x3f,0x40,0x40,0x40,0x3f},{0x1f,0x20,0x40,0x20,0x1f},{0x3f,0x40,0x38,0x40,0x3f},
    {0x63,0x14,0x08,0x14,0x63},{0x07,0x08,0x70,0x08,0x07},{0x61,0x51,0x49,0x45,0x43},{0x00,0x7f,0x41,0x41,0x00},
    {0x02,0x04,0x08,0x10,0x20},{0x00,0x41,0x41,0x7f,0x00},{0x04,0x02,0x01,0x02,0x04},{0x40,0x40,0x40,0x40,0x40},
    {0x00,0x01,0x02,0x04,0x00},{0x20,0x54,0x54,0x54,0x78},{0x7f,0x48,0x44,0x44,0x38},{0x38,0x44,0x44,0x44,0x20},
    {0x38,0x44,0x44,0x48,0x7f},{0x38,0x54,0x54,0x54,0x18},{0x08,0x7e,0x09,0x01,0x02},{0x0c,0x52,0x52,0x52,0x3e},
    {0x7f,0x08,0x04,0x04,0x78},{0x00,0x44,0x7d,0x40,0x00},{0x20,0x40,0x44,0x3d,0x00},{0x7f,0x10,0x28,0x44,0x00},
    {0x00,0x41,0x7f,0x40,0x00},{0x7c,0x04,0x18,0x04,0x78},{0x7c,0x08,0x04,0x04,0x78},{0x38,0x44,0x44,0x44,0x38},
    {0x7c,0x14,0x14,0x14,0x08},{0x08,0x14,0x14,0x18,0x7c},{0x7c,0x08,0x04,0x04,0x08},{0x48,0x54,0x54,0x54,0x20},
    {0x04,0x3f,0x44,0x40,0x20},{0x3c,0x40,0x40,0x20,0x7c},{0x1c,0x20,0x40,0x20,0x1c},{0x3c,0x40,0x30,0x40,0x3c},
    {0x44,0x28,0x10,0x28,0x44},{0x0c,0x50,0x50,0x50,0x3c},{0x44,0x64,0x54,0x4c,0x44},{0x00,0x08,0x36,0x41,0x00},
    {0x00,0x00,0x7f,0x00,0x00},{0x00,0x41,0x36,0x08,0x00},{0x10,0x08,0x08,0x10,0x08}
};

static void draw_label(uint32_t *b, int bw, int bh, int lx, int ly, const char *text) {
    int scale = 3;
    int len = (int)strlen(text);
    int pad_x = 14, pad_y = 10;
    int box_w = len * (6 * scale) + pad_x * 2;
    int box_h = 7 * scale + pad_y * 2;
    draw_rect_alpha(b, bw, bh, lx - pad_x, ly - pad_y, box_w, box_h, 0xff111827, 0.85f);
    for (int i = 0; i < len; i++) {
        unsigned char ch = (unsigned char)text[i];
        if (ch < 32 || ch > 126) ch = '?';
        const uint8_t *glyph = FONT5X7[ch - 32];
        int gx = lx + i * (6 * scale);
        for (int col = 0; col < 5; col++) {
            for (int row = 0; row < 7; row++) {
                if (glyph[col] & (1 << row)) {
                    draw_rect_alpha(b, bw, bh, gx + col * scale, ly + row * scale, scale, scale, 0xffffffff, 1.0f);
                }
            }
        }
    }
}

struct ink_label {
    int x, y, w, h;
    uint32_t *bgra; /* optional rendered BGRA bitmap (for Japanese/UTF-8) */
    char text[256];
};
#define MAX_LABELS 16

static void draw_bgra(uint32_t *b, int bw, int bh, int dx, int dy, int w, int h, const uint32_t *src) {
    for (int row = 0; row < h; row++) {
        int ty = dy + row;
        if (ty < 0 || ty >= bh) continue;
        for (int col = 0; col < w; col++) {
            int tx = dx + col;
            if (tx < 0 || tx >= bw) continue;
            uint32_t s = src[row * w + col];
            int sa = (s >> 24) & 0xff;
            if (sa == 0) continue;
            if (sa == 255) {
                b[ty * bw + tx] = s;
                continue;
            }
            int inv = 255 - sa;
            uint32_t d = b[ty * bw + tx];
            int oa = sa + (((d >> 24) & 0xff) * inv >> 8);
            int rr = ((((s >> 16) & 0xff) * sa) + (((d >> 16) & 0xff) * inv)) >> 8;
            int gg = ((((s >> 8) & 0xff) * sa) + (((d >> 8) & 0xff) * inv)) >> 8;
            int bb = (((s & 0xff) * sa) + ((d & 0xff) * inv)) >> 8;
            b[ty * bw + tx] = ((uint32_t)oa << 24) | ((uint32_t)rr << 16) | ((uint32_t)gg << 8) | (uint32_t)bb;
        }
    }
}

static void clear_labels(struct ink_label *labels, int *count) {
    for (int i = 0; i < *count; i++) {
        free(labels[i].bgra);
        labels[i].bgra = NULL;
    }
    *count = 0;
}

static void commit_frame(void) {
    uint32_t attach[] = { ID_BUFFER, 0, 0 };
    uint32_t damage[] = { 0, 0, (uint32_t)g_width, (uint32_t)g_height };
    wl_req(ID_SURFACE, 1, attach, 3, -1); /* attach */
    wl_req(ID_SURFACE, 9, damage, 4, -1); /* damage_buffer */
    wl_req(ID_SURFACE, 6, NULL, 0, -1);   /* commit */
}

int main(int argc, char **argv) {
    if (argc >= 3) {
        g_width = atoi(argv[1]);
        g_height = atoi(argv[2]);
    }
    wl_fd = wl_connect();
    if (wl_fd < 0) {
        fprintf(stderr, "skydive-pointer-overlay: failed to connect to Wayland\n");
        return 1;
    }

    uint32_t reg_id = ID_REGISTRY;
    wl_req(ID_DISPLAY, 1, &reg_id, 1, -1); /* wl_display.get_registry */
    uint32_t cb_id = ID_CALLBACK;
    wl_req(ID_DISPLAY, 0, &cb_id, 1, -1);  /* wl_display.sync */

    for (int i = 0; i < 40 && (!g_compositor || !g_shm || !g_layer_shell || !g_seat); i++) {
        struct pollfd p = { .fd = wl_fd, .events = POLLIN };
        poll(&p, 1, 25);
        wl_process_events();
    }
    if (!g_compositor || !g_shm || !g_layer_shell) {
        fprintf(stderr, "skydive-pointer-overlay: missing Wayland globals (compositor=%u shm=%u layer_shell=%u)\n",
                g_compositor, g_shm, g_layer_shell);
        return 1;
    }

    wl_bind(g_compositor, "wl_compositor", 4, ID_COMPOSITOR);
    wl_bind(g_shm, "wl_shm", 1, ID_SHM);
    wl_bind(g_layer_shell, "zwlr_layer_shell_v1", 1, ID_LAYER_SHELL);
    if (g_seat) {
        wl_bind(g_seat, "wl_seat", 1, ID_SEAT);
        uint32_t ptr_id = ID_POINTER;
        wl_req(ID_SEAT, 0, &ptr_id, 1, -1); /* wl_seat.get_pointer */
    }

    /* Create wl_surface + empty wl_region for click-through */
    uint32_t surf_id = ID_SURFACE;
    wl_req(ID_COMPOSITOR, 0, &surf_id, 1, -1); /* create_surface */
    uint32_t regn_id = ID_REGION;
    wl_req(ID_COMPOSITOR, 1, &regn_id, 1, -1); /* create_region */
    wl_req(ID_SURFACE, 5, &regn_id, 1, -1);    /* set_input_region(empty) */
    wl_req(ID_REGION, 0, NULL, 0, -1);         /* region.destroy */

    /* Create zwlr_layer_surface_v1: get_layer_surface(id, surface, output=0, layer=3 OVERLAY, namespace) */
    {
        const char *ns = "skydive-pointer";
        uint32_t nlen = (uint32_t)strlen(ns) + 1;
        uint32_t npad = (nlen + 3) & ~3u;
        unsigned char req[64] = {0};
        uint32_t total = 8 + 4 + 4 + 4 + 4 + 4 + npad;
        uint32_t obj = ID_LAYER_SHELL;
        uint32_t hdr = (total << 16) | 0;
        uint32_t ls_id = ID_LAYER_SURFACE, sf = ID_SURFACE, out = 0, layer = 3;
        memcpy(req + 0, &obj, 4);
        memcpy(req + 4, &hdr, 4);
        memcpy(req + 8, &ls_id, 4);
        memcpy(req + 12, &sf, 4);
        memcpy(req + 16, &out, 4);
        memcpy(req + 20, &layer, 4);
        memcpy(req + 24, &nlen, 4);
        memcpy(req + 28, ns, nlen);
        wl_send(req, total, -1);
    }
    uint32_t size_args[] = { (uint32_t)g_width, (uint32_t)g_height };
    wl_req(ID_LAYER_SURFACE, 0, size_args, 2, -1); /* set_size */
    uint32_t anchor = 1 | 2 | 4 | 8; /* top|bottom|left|right */
    wl_req(ID_LAYER_SURFACE, 1, &anchor, 1, -1);   /* set_anchor */
    int32_t excl = -1;
    wl_req(ID_LAYER_SURFACE, 2, (uint32_t *)&excl, 1, -1); /* set_exclusive_zone(-1) */
    uint32_t kbd = 0;
    wl_req(ID_LAYER_SURFACE, 4, &kbd, 1, -1);      /* set_keyboard_interactivity(0) */
    wl_req(ID_SURFACE, 6, NULL, 0, -1);            /* initial commit */

    for (int i = 0; i < 40 && !g_configured; i++) {
        struct pollfd p = { .fd = wl_fd, .events = POLLIN };
        poll(&p, 1, 25);
        wl_process_events();
    }

    /* Allocate SHM buffer */
    g_buf_size = (size_t)g_width * (size_t)g_height * 4;
    int mfd = memfd_create("skydive-pointer", MFD_CLOEXEC);
    if (mfd < 0 || ftruncate(mfd, (off_t)g_buf_size) < 0) return 1;
    g_pixels = mmap(NULL, g_buf_size, PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
    if (g_pixels == MAP_FAILED) return 1;
    memset(g_pixels, 0, g_buf_size);

    uint32_t pool_args[] = { ID_SHM_POOL, (uint32_t)g_buf_size };
    wl_req(ID_SHM, 0, pool_args, 2, mfd);
    close(mfd);
    uint32_t buf_args[] = { ID_BUFFER, 0, (uint32_t)g_width, (uint32_t)g_height, (uint32_t)(g_width * 4), 0 };
    wl_req(ID_SHM_POOL, 0, buf_args, 6, -1);
    if (g_vkb_mgr && g_seat) {
        g_vkb_mgr_id = g_next_id++;
        wl_bind(g_vkb_mgr, "zwp_virtual_keyboard_manager_v1", 1, g_vkb_mgr_id);
    }
    commit_frame();

    /* Pointer state (wayluse style) */
    double x = g_width * 0.5, y = g_height * 0.5;
    double tx = x, ty = y, vx = 0, vy = 0;
    double angle = -2.236, target_angle = -2.236, angle_vel = 0;
    int visible = 0, moving = 0, dirty = 0;
    double click_anim = 0.0;
    int click_x = 0, click_y = 0;
    uint32_t color = 0xff3b82f6; /* sky blue */
    int ink_bg = 0;
    struct ink_label labels[MAX_LABELS];
    int label_count = 0;

    fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK);
    char linebuf[8192];
    size_t linelen = 0;
    struct timespec last_tick;
    clock_gettime(CLOCK_MONOTONIC, &last_tick);

    for (;;) {
        struct pollfd pfds[2] = {
            { .fd = STDIN_FILENO, .events = POLLIN },
            { .fd = wl_fd, .events = POLLIN },
        };
        int timeout_ms = (moving || click_anim > 0.0) ? 16 : 100;
        int ret = poll(pfds, 2, timeout_ms);
        if (ret < 0 && errno != EINTR) break;

        if (pfds[1].revents & POLLIN) wl_process_events();
        if (pfds[1].revents & (POLLERR | POLLHUP)) break;

        if (pfds[0].revents & POLLIN) {
            char tmp[256];
            ssize_t r = read(STDIN_FILENO, tmp, sizeof(tmp));
            if (r == 0) break;
            if (r > 0) {
                for (ssize_t i = 0; i < r; i++) {
                    if (tmp[i] == '\n') {
                        linebuf[linelen] = '\0';
                        int nx = 0, ny = 0;
                        double degrees;
                        if (sscanf(linebuf, "angle %lf", &degrees) == 1 && fabs(degrees) <= 360) {
                            target_angle = angle + wrap_angle(degrees * M_PI / 180.0 - angle);
                            visible = 1; moving = 1; dirty = 1;
                            clock_gettime(CLOCK_MONOTONIC, &last_tick);
                        } else if (sscanf(linebuf, "move %d %d", &nx, &ny) == 2) {
                            if (!visible) { x = nx; y = ny; }
                            double dx = nx - x, dy = ny - y;
                            if (hypot(dx, dy) > 4.0) {
                                double next_ang = atan2(dy, dx);
                                target_angle = angle + wrap_angle(next_ang - angle);
                            }
                            tx = nx; ty = ny;
                            visible = 1; moving = 1; dirty = 1;
                            clock_gettime(CLOCK_MONOTONIC, &last_tick);
                        } else if (sscanf(linebuf, "click %d %d", &nx, &ny) == 2) {
                            if (!visible) { x = nx; y = ny; }
                            double dx = nx - x, dy = ny - y;
                            if (hypot(dx, dy) > 4.0) {
                                double next_ang = atan2(dy, dx);
                                target_angle = angle + wrap_angle(next_ang - angle);
                            }
                            tx = nx; ty = ny;
                            click_x = nx; click_y = ny;
                            click_anim = 1.0;
                            visible = 1; moving = 1; dirty = 1;
                            clock_gettime(CLOCK_MONOTONIC, &last_tick);
                        } else if (strncmp(linebuf, "ink_bg ", 7) == 0) {
                            int next_bg = (strcmp(linebuf + 7, "on") == 0);
                            if (next_bg && !ink_bg) {
                                /* Starting a new overlay card clears previous labels */
                                clear_labels(labels, &label_count);
                            }
                            ink_bg = next_bg;
                            dirty = 1;
                        } else if (strncmp(linebuf, "ink_img ", 8) == 0) {
                            int lx = 0, ly = 0, lw = 0, lh = 0;
                            char imgpath[256] = {0};
                            if (sscanf(linebuf + 8, "%d %d %d %d %255s", &lx, &ly, &lw, &lh, imgpath) == 5 &&
                                lw > 0 && lh > 0 && lw <= 1920 && lh <= 400 && label_count < MAX_LABELS) {
                                size_t nbytes = (size_t)lw * (size_t)lh * 4;
                                FILE *f = fopen(imgpath, "rb");
                                if (f) {
                                    uint32_t *pix = malloc(nbytes);
                                    if (pix && fread(pix, 1, nbytes, f) == nbytes) {
                                        labels[label_count].x = lx;
                                        labels[label_count].y = ly;
                                        labels[label_count].w = lw;
                                        labels[label_count].h = lh;
                                        labels[label_count].bgra = pix;
                                        labels[label_count].text[0] = '\0';
                                        label_count++;
                                        dirty = 1;
                                    } else {
                                        free(pix);
                                    }
                                    fclose(f);
                                }
                                unlink(imgpath);
                            }
                        } else if (strncmp(linebuf, "ink_text ", 9) == 0) {
                            int lx = 0, ly = 0;
                            char *p = linebuf + 9;
                            if (sscanf(p, "%d %d", &lx, &ly) == 2 && label_count < MAX_LABELS) {
                                char *sp = strchr(p, ' ');
                                if (sp) sp = strchr(sp + 1, ' ');
                                if (sp && sp[1]) {
                                    labels[label_count].x = lx;
                                    labels[label_count].y = ly;
                                    labels[label_count].w = 0;
                                    labels[label_count].h = 0;
                                    labels[label_count].bgra = NULL;
                                    snprintf(labels[label_count].text, sizeof(labels[label_count].text), "%s", sp + 1);
                                    label_count++;
                                    dirty = 1;
                                }
                            }
                        } else if (strcmp(linebuf, "ink_clear") == 0) {
                            ink_bg = 0;
                            clear_labels(labels, &label_count);
                            dirty = 1;
                        } else if (strncmp(linebuf, "type_hex ", 9) == 0) {
                            const char *hex = linebuf + 9;
                            size_t hlen = strlen(hex);
                            unsigned char decoded[4096];
                            size_t dlen = 0;
                            for (size_t hi = 0; hi + 1 < hlen && dlen < sizeof(decoded); hi += 2) {
                                int a = hex_val(hex[hi]);
                                int b = hex_val(hex[hi + 1]);
                                if (a < 0 || b < 0) break;
                                decoded[dlen++] = (unsigned char)((a << 4) | b);
                            }
                            int rc = wl_type_utf8(decoded, dlen);
                            printf("typed %s\n", rc == 0 ? "ok" : "err");
                            fflush(stdout);
                        } else if (strcmp(linebuf, "get_pos") == 0) {
                            if (g_seat) {
                                /* Temporarily set full input region (NULL = 0) to trigger wl_pointer.enter */
                                uint32_t null_reg = 0;
                                g_probe_active = 1;
                                wl_req(ID_SURFACE, 5, &null_reg, 1, -1); /* set_input_region(NULL) */
                                wl_req(ID_SURFACE, 6, NULL, 0, -1);      /* commit */
                            } else {
                                printf("pos -1 -1\n");
                                fflush(stdout);
                            }
                        } else if (strcmp(linebuf, "hide") == 0) {
                            visible = 0; moving = 0; click_anim = 0.0; dirty = 1;
                        } else if (strcmp(linebuf, "quit") == 0) {
                            return 0;
                        }
                        linelen = 0;
                    } else if (linelen + 1 < sizeof(linebuf)) {
                        linebuf[linelen++] = tmp[i];
                    }
                }
            }
        }
        if (pfds[0].revents & POLLHUP) break;

        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        double dt = (now.tv_sec - last_tick.tv_sec) + (now.tv_nsec - last_tick.tv_nsec) / 1e9;
        if (dt > 0.05) dt = 0.016;
        last_tick = now;

        if (moving) {
            overlay_spring(&x, &vx, tx, dt);
            overlay_spring(&y, &vy, ty, dt);
            overlay_spring(&angle, &angle_vel, target_angle, dt);
            dirty = 1;
            if (fabs(x - tx) < 0.1 && fabs(y - ty) < 0.1 &&
                fabs(vx) < 1.0 && fabs(vy) < 1.0 &&
                fabs(angle - target_angle) < 0.002) {
                x = tx; y = ty; angle = target_angle;
                vx = vy = angle_vel = 0;
                moving = 0;
            }
        }
        if (click_anim > 0.0) {
            click_anim -= dt * 3.0;
            if (click_anim < 0.0) click_anim = 0.0;
            dirty = 1;
        }

        if (dirty) {
            memset(g_pixels, 0, g_buf_size);
            if (ink_bg) {
                draw_rect_alpha(g_pixels, g_width, g_height, 0, 0, g_width, g_height, 0xff000000, 0.35f);
            }
            for (int i = 0; i < label_count; i++) {
                if (labels[i].bgra) {
                    draw_bgra(g_pixels, g_width, g_height, labels[i].x, labels[i].y,
                              labels[i].w, labels[i].h, labels[i].bgra);
                } else {
                    draw_label(g_pixels, g_width, g_height, labels[i].x, labels[i].y, labels[i].text);
                }
            }
            if (click_anim > 0.0) {
                float radius = (float)((1.0 - click_anim) * 28.0 + 4.0);
                draw_ring(g_pixels, g_width, g_height, click_x, click_y, radius, (float)click_anim * 0.85f, color);
            }
            if (visible) {
                double speed = hypot(vx, vy);
                double stretch = speed / 30000.0;
                if (stretch > 0.2) stretch = 0.2;
                int tip_x = 0, tip_y = 0;
                pointer_tip_offset(angle, stretch, &tip_x, &tip_y);
                int gx = (int)lround(x) - tip_x;
                int gy = (int)lround(y) - tip_y;
                pointer_draw(g_pixels, g_width, g_height, gx, gy, color, angle, stretch, 1, 1);
            }
            commit_frame();
            dirty = 0;
        }
    }
    return 0;
}
