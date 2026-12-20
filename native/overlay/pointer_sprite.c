#include "pointer_sprite.h"
#include <math.h>
#include <stddef.h>

#define SPRSCALE 0.20f
#define CURVE_STEPS 12
#define MAX_VERTICES (8 * CURVE_STEPS)

/* signed distance to polygon (<0 inside) via winding number */
static float poly_dist(float px, float py, const float (*p)[2], int n)
{
	float dmin = 1e9f;
	int wn = 0;
	for (int i = 0, j = n - 1; i < n; j = i++) {
		float ax = p[j][0], ay = p[j][1];
		float bx = p[i][0], by = p[i][1];
		float ex = bx - ax, ey = by - ay;
		float wx = px - ax, wy = py - ay;
		float t = (wx * ex + wy * ey) / (ex * ex + ey * ey);
		if (t < 0)
			t = 0;
		if (t > 1)
			t = 1;
		float dx = wx - t * ex, dy = wy - t * ey;
		float d2 = dx * dx + dy * dy;
		if (d2 < dmin)
			dmin = d2;
		if (ay <= py) {
			if (by > py && ex * wy - ey * wx > 0)
				wn++;
		} else if (by <= py && ex * wy - ey * wx < 0)
			wn--;
	}
	return wn ? -sqrtf(dmin) : sqrtf(dmin);
}

static float clampf(float v)
{
	return v < 0 ? 0 : v > 1 ? 1 : v;
}

/* premultiplied src-over */
static void blendpx(uint32_t *b, int bw, int bh, int x, int y,
		    uint32_t c, float a)
{
	if (x < 0 || y < 0 || x >= bw || y >= bh || a <= 0)
		return;
	if (a > 1)
		a = 1;
	int sa = (int)(a * ((c >> 24) & 0xff) + 0.5f);
	int inv = 255 - sa;
	uint32_t d = b[y * bw + x];
	int oa = sa + (((d >> 24) & 0xff) * inv >> 8);
	int r = ((((c >> 16) & 0xff) * sa) +
		 (((d >> 16) & 0xff) * inv)) >> 8;
	int g = ((((c >> 8) & 0xff) * sa) +
		 (((d >> 8) & 0xff) * inv)) >> 8;
	int bl = (((c & 0xff) * sa) + ((d & 0xff) * inv)) >> 8;
	b[y * bw + x] = (uint32_t)oa << 24 | (uint32_t)r << 16 |
			(uint32_t)g << 8 | (uint32_t)bl;
}

static const char digits[][16] = {
	"###" "#.#" "#.#" "#.#" "###", /* 0 */
	".#." "##." ".#." ".#." "###", /* 1 */
	"###" "..#" "###" "#.." "###", /* 2 */
	"###" "..#" "##." "..#" "###", /* 3 */
	"#.#" "#.#" "###" "..#" "..#", /* 4 */
	"###" "#.." "###" "..#" "###", /* 5 */
	"###" "#.." "###" "#.#" "###", /* 6 */
	"###" "..#" "..#" ".#." ".#.", /* 7 */
};

/* Squash & stretch along the rest-pose heading axis: scale by (1+s) along
 * the direction the arrow points and by (1-0.55s) perpendicular to it,
 * preserving area like the browser overlay's CSS scale(sx, sy). The arrow's
 * rest heading is -2.236 rad; u is that unit vector in sprite space. */
static void squash(float x, float y, float s, float *ox, float *oy)
{
	const float ux = -0.617193f, uy = -0.786795f; /* cos/sin(-2.236) */
	float a = x * ux + y * uy;
	float k = (1.0f - 0.55f * s), m = 1.55f * s * a;
	*ox = k * x + m * ux;
	*oy = k * y + m * uy;
}

void pointer_tip_offset(double heading, double stretch, int *x, int *y)
{
	float angle = (float)heading - (-2.236f);
	float c = cosf(angle) * SPRSCALE, sn = sinf(angle) * SPRSCALE;
	/* tip sits at sprite-space (-50, -46): sx*c - sy*sn reproduces the
	 * original -50c + 46sn / -50sn - 46c when stretch is zero */
	float sx, sy;
	squash(-50.0f, -46.0f, (float)stretch, &sx, &sy);
	*x = (int)lroundf(sx * c - sy * sn);
	*y = (int)lroundf(sx * sn + sy * c);
}

void pointer_draw(uint32_t *b, int bw, int bh, int gx, int gy,
		  uint32_t col, double heading, double stretch, int id, int active)
{
	/* The SVG points toward its upper-left corner in its original pose. */
	const float start_angle = -2.236f;
	float angle = heading - start_angle;
	float c = cosf(angle) * SPRSCALE, sn = sinf(angle) * SPRSCALE;
	float p[MAX_VERTICES][2];
	int n = 0;
	const float segments[][8] = {
		{24, 13, 11, 10, 4, 18, 9, 31},
		{9, 31, 9, 31, 43, 106, 43, 106},
		{43, 106, 48, 118, 60, 117, 64, 105},
		{64, 105, 64, 105, 75, 76, 75, 76},
		/* Q 77 70 83 66, converted to a cubic. */
		{75, 76, 76.333333f, 72, 79, 68.666667f, 83, 66},
		{83, 66, 83, 66, 109, 50, 109, 50},
		{109, 50, 122, 42, 121, 32, 107, 29},
		{107, 29, 107, 29, 24, 13, 24, 13},
	};
	for (size_t i = 0; i < sizeof(segments) / sizeof(segments[0]); i++) {
		const float *q = segments[i];
		for (int j = 0; j < CURVE_STEPS; j++) {
			float t = (float)j / CURVE_STEPS, u = 1 - t;
			float x = u*u*u*q[0] + 3*u*u*t*q[2] + 3*u*t*t*q[4] + t*t*t*q[6] - 64;
			float y = u*u*u*q[1] + 3*u*u*t*q[3] + 3*u*t*t*q[5] + t*t*t*q[7] - 64;
			float qx, qy;
			squash(x, y, (float)stretch, &qx, &qy);
			p[n][0] = qx * c - qy * sn;
			p[n++][1] = qx * sn + qy * c;
		}
	}
	for (int y = -32; y <= 32; y++)
		for (int x = -32; x <= 32; x++) {
			float d = poly_dist((float)x, (float)y,
					    (const float (*)[2])p, n);
			float fill = clampf(0.5f - d);
			float stroke = clampf(0.5f + 3.5f * SPRSCALE - fabsf(d));
			blendpx(b, bw, bh, gx + x, gy + y, col, fill * 0.5f);
			blendpx(b, bw, bh, gx + x, gy + y, 0xffffffff, stroke);
		}
	/* id badge only when multiple pointers are on screen */
	if (active < 2)
		return;
	int bx = gx + (int)(cosf(heading) * 14.0f);
	int by = gy + (int)(sinf(heading) * 14.0f);
	for (int y = -7; y <= 7; y++)
		for (int x = -7; x <= 7; x++) {
			float dc = sqrtf((float)(x * x + y * y));
			blendpx(b, bw, bh, bx + x, by + y, 0xffffffff,
				clampf(5.2f - dc));
			blendpx(b, bw, bh, bx + x, by + y, col,
				clampf(4.0f - dc));
		}
	const char *d = digits[id & 7];
	for (int y = 0; y < 5; y++)
		for (int x = 0; x < 3; x++)
			if (d[y * 3 + x] == '#')
				blendpx(b, bw, bh, bx - 2 + x, by - 2 + y,
					0xff202020, 1.0f);
}
