#ifndef THREERT_CLIENT_H
#define THREERT_CLIENT_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ThreeRTClient ThreeRTClient;

/// Creates a new headless ThreeRT native client instance.
ThreeRTClient *threert_client_create(void);

/// Destroys a client instance and frees all GPU, JS, and package resources.
void threert_client_destroy(ThreeRTClient *client);

/// Attaches a CoreAnimation `CAMetalLayer *` to the client and configures the Metal swapchain.
bool threert_client_attach_metal_layer(
    ThreeRTClient *client,
    void *ca_metal_layer_ptr,
    uint32_t width,
    uint32_t height,
    float scale_factor
);

/// Resizes the attached Metal swapchain and LiveCore render targets.
bool threert_client_resize(
    ThreeRTClient *client,
    uint32_t width,
    uint32_t height,
    float scale_factor
);

/// Loads an inline UTF-8 game JS bundle with the given asset root directory path.
bool threert_client_load_bundle(
    ThreeRTClient *client,
    const char *js_utf8,
    const char *asset_root_utf8
);

/// Loads a `threert/1` package from `threert://`, `threerts://`, `https://`, `http://`, or a local directory.
bool threert_client_load_url(ThreeRTClient *client, const char *url_utf8);

/// Advances the game simulation and renders one frame (presenting to the attached CAMetalLayer if present).
bool threert_client_step_frame(ThreeRTClient *client, float dt_seconds);

/// Orbits the viewer camera around its target when the game does not capture pointer input.
void threert_client_orbit(ThreeRTClient *client, float delta_yaw, float delta_pitch);

/// Pans the viewer camera target in the view plane.
void threert_client_pan(ThreeRTClient *client, float dx, float dy);

/// Zooms the viewer camera toward/away from its target.
void threert_client_zoom(ThreeRTClient *client, float delta);

/// Applies fly-camera movement in the view plane.
void threert_client_fly_input(
    ThreeRTClient *client,
    float forward,
    float right,
    float up,
    float dt
);

/// Dispatches a normalized (0..1) tap or click at `(norm_u, norm_v)` into the scene/game.
bool threert_client_tap_or_click(ThreeRTClient *client, float norm_u, float norm_v);

/// Sends a key press or release event (e.g. `"W"`, `"Space"`, `"R"`).
void threert_client_send_key(ThreeRTClient *client, const char *key_utf8, bool pressed);

/// Dispatches a named game event with a JSON payload string (or NULL for `{}`).
bool threert_client_send_event(
    ThreeRTClient *client,
    const char *event_utf8,
    const char *payload_json_utf8
);

/// Returns a newly allocated UTF-8 JSON string when the HUD has changed since the last poll, or NULL otherwise.
/// Caller must free non-NULL pointers with `threert_client_string_free`.
char *threert_client_poll_hud_json(ThreeRTClient *client);

/// Returns a newly allocated UTF-8 JSON snapshot of the current game state and renderer metadata.
/// Caller must free non-NULL pointers with `threert_client_string_free`.
char *threert_client_state_json(ThreeRTClient *client);

/// Returns the last error message (borrowed pointer valid until the next FFI call on `client`), or NULL.
const char *threert_client_last_error(const ThreeRTClient *client);

/// Frees a UTF-8 string returned by `threert_client_poll_hud_json` or `threert_client_state_json`.
void threert_client_string_free(char *ptr);

#ifdef __cplusplus
}
#endif

#endif /* THREERT_CLIENT_H */
