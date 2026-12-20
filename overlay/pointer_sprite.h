#ifndef POINTER_SPRITE_H
#define POINTER_SPRITE_H

#include <stdint.h>

/* Offset from the drawing origin to the rounded tip, in logical pixels. */
void pointer_tip_offset(double heading, double stretch, int *x, int *y);

void pointer_draw(uint32_t *buffer, int width, int height, int x, int y,
                  uint32_t color, double heading, double stretch, int id, int active);

#endif
