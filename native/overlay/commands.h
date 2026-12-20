#pragma once
#include <stdio.h>
#include <string.h>

/* Match MAX_CONFIRMATION_SCALARS in desktop.ts at four UTF-8 bytes per scalar. */
#define MAX_CONFIRMATION_BYTES (32 * 4)

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static size_t decode_hex(const char *hex, unsigned char *out, size_t max_out) {
    size_t hlen = strlen(hex), dlen = 0;
    for (size_t i = 0; i + 1 < hlen && dlen < max_out; i += 2) {
        int a = hex_val(hex[i]), b = hex_val(hex[i + 1]);
        if (a < 0 || b < 0) break;
        out[dlen++] = (unsigned char)((a << 4) | b);
    }
    return dlen;
}

static int parse_confirm_hex(const char *line, int *x, int *y, int *ms,
                             char action[static MAX_CONFIRMATION_BYTES + 1]) {
    int offset;
    if (strncmp(line, "confirm_hex ", 12) != 0) return 0;
    const char *args = line + 12;
    if (sscanf(args, "%d %d %d %n", x, y, ms, &offset) != 3 || !args[offset]) return 0;
    unsigned char decoded[MAX_CONFIRMATION_BYTES];
    size_t n = decode_hex(args + offset, decoded, sizeof(decoded));
    if (!n || args[offset + 2 * n] || memchr(decoded, '\0', n)) return 0;
    memcpy(action, decoded, n);
    action[n] = '\0';
    return 1;
}
