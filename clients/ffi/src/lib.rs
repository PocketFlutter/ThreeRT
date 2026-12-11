pub mod package;
pub mod session;

use crate::session::ClientSession;
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::Path;

pub struct ThreeRTClient {
    inner: ClientSession,
}

unsafe fn cstr_to_str<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    CStr::from_ptr(ptr).to_str().ok()
}

fn alloc_c_string(s: String) -> *mut c_char {
    let clean = s.replace('\0', " ");
    match CString::new(clean) {
        Ok(cs) => cs.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_create() -> *mut ThreeRTClient {
    let client = Box::new(ThreeRTClient {
        inner: ClientSession::new(),
    });
    Box::into_raw(client)
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_destroy(client: *mut ThreeRTClient) {
    if !client.is_null() {
        drop(Box::from_raw(client));
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_attach_metal_layer(
    client: *mut ThreeRTClient,
    ca_metal_layer_ptr: *mut c_void,
    width: u32,
    height: u32,
    scale_factor: f32,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    match c
        .inner
        .attach_metal_layer(ca_metal_layer_ptr, width, height, scale_factor)
    {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_resize(
    client: *mut ThreeRTClient,
    width: u32,
    height: u32,
    scale_factor: f32,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    match c.inner.resize(width, height, scale_factor) {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_load_bundle(
    client: *mut ThreeRTClient,
    js_utf8: *const c_char,
    asset_root_utf8: *const c_char,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    let Some(js) = cstr_to_str(js_utf8) else {
        c.inner.set_error("js_utf8 is null or invalid UTF-8");
        return false;
    };
    let root = cstr_to_str(asset_root_utf8).unwrap_or(".");
    match c.inner.load_bundle(js, Path::new(root)) {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_load_url(
    client: *mut ThreeRTClient,
    url_utf8: *const c_char,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    let Some(url) = cstr_to_str(url_utf8) else {
        c.inner.set_error("url_utf8 is null or invalid UTF-8");
        return false;
    };
    match c.inner.load_url(url) {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_step_frame(
    client: *mut ThreeRTClient,
    dt_seconds: f32,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    match c.inner.step_frame(dt_seconds) {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_orbit(
    client: *mut ThreeRTClient,
    delta_yaw: f32,
    delta_pitch: f32,
) {
    if let Some(c) = client.as_mut() {
        c.inner.orbit(delta_yaw, delta_pitch);
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_pan(client: *mut ThreeRTClient, dx: f32, dy: f32) {
    if let Some(c) = client.as_mut() {
        c.inner.pan(dx, dy);
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_zoom(client: *mut ThreeRTClient, delta: f32) {
    if let Some(c) = client.as_mut() {
        c.inner.zoom(delta);
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_fly_input(
    client: *mut ThreeRTClient,
    forward: f32,
    right: f32,
    up: f32,
    dt: f32,
) {
    if let Some(c) = client.as_mut() {
        c.inner.fly_input(forward, right, up, dt);
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_tap_or_click(
    client: *mut ThreeRTClient,
    norm_u: f32,
    norm_v: f32,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    match c.inner.tap_or_click(norm_u, norm_v) {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_send_key(
    client: *mut ThreeRTClient,
    key_utf8: *const c_char,
    pressed: bool,
) {
    let Some(c) = client.as_mut() else {
        return;
    };
    if let Some(key) = cstr_to_str(key_utf8) {
        c.inner.send_key(key, pressed);
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_send_event(
    client: *mut ThreeRTClient,
    event_utf8: *const c_char,
    payload_json_utf8: *const c_char,
) -> bool {
    let Some(c) = client.as_mut() else {
        return false;
    };
    c.inner.clear_error();
    let Some(ev) = cstr_to_str(event_utf8) else {
        c.inner.set_error("event_utf8 is null or invalid UTF-8");
        return false;
    };
    let payload = cstr_to_str(payload_json_utf8).unwrap_or("{}");
    match c.inner.send_event(ev, payload) {
        Ok(()) => true,
        Err(e) => {
            c.inner.set_error(format!("{e:#}"));
            false
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_poll_hud_json(
    client: *mut ThreeRTClient,
) -> *mut c_char {
    let Some(c) = client.as_mut() else {
        return std::ptr::null_mut();
    };
    match c.inner.poll_hud_json() {
        Some(json) => alloc_c_string(json),
        None => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_state_json(client: *mut ThreeRTClient) -> *mut c_char {
    let Some(c) = client.as_mut() else {
        return std::ptr::null_mut();
    };
    alloc_c_string(c.inner.state_json())
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_last_error(
    client: *const ThreeRTClient,
) -> *const c_char {
    let Some(c) = client.as_ref() else {
        return std::ptr::null();
    };
    match c.inner.last_error_cstr() {
        Some(s) => s.as_ptr(),
        None => std::ptr::null(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn threert_client_string_free(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(CString::from_raw(ptr));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c_abi_smoke_create_state_hud_error_and_destroy() {
        unsafe {
            let client = threert_client_create();
            assert!(!client.is_null());

            // Initially no HUD update and no error.
            assert!(threert_client_poll_hud_json(client).is_null());
            assert!(threert_client_last_error(client).is_null());

            // State JSON is valid JSON with loaded = false.
            let state_ptr = threert_client_state_json(client);
            assert!(!state_ptr.is_null());
            let state_str = CStr::from_ptr(state_ptr).to_str().unwrap().to_owned();
            threert_client_string_free(state_ptr);
            let parsed: serde_json::Value = serde_json::from_str(&state_str).unwrap();
            assert_eq!(parsed["loaded"], false);

            // Attaching a null Metal layer fails cleanly and sets last_error.
            assert!(!threert_client_attach_metal_layer(
                client,
                std::ptr::null_mut(),
                1280,
                720,
                2.0
            ));
            let err_ptr = threert_client_last_error(client);
            assert!(!err_ptr.is_null());
            let err_str = CStr::from_ptr(err_ptr).to_str().unwrap();
            assert!(!err_str.is_empty());

            // Camera controls on an unloaded client are safe no-ops.
            threert_client_orbit(client, 0.1, 0.1);
            threert_client_pan(client, 5.0, -5.0);
            threert_client_zoom(client, 10.0);
            threert_client_fly_input(client, 1.0, 0.0, 0.0, 0.016);

            threert_client_destroy(client);
        }
    }
}
