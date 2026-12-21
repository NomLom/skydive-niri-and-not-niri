#pragma once
#include <gtk/gtk.h>
#include <stdint.h>

/* The desktop session supplies logical monitor geometry and the human wl_seat. */
gboolean setup_layer(GtkWindow *window, const GdkRectangle *geometry, uint32_t seat);
void update_blur(GtkWidget *window, cairo_region_t *region);
void reset_layer(void);
