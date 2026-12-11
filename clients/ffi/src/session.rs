use crate::package::{load_package, parse_threert_url, spawn_sse_listener, PackageSource};
use anyhow::{anyhow, bail, Result};
use glam::Vec3;
use std::ffi::{c_void, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use threert_render::gpu;
use threert_render::host::{launch_message_with_caps, InputTracker};
use threert_render::live::{frame_spp, Camera, LiveCore};
use threert_render::script::{set_asset_root, GameCode, GameSession};

const BLIT_WGSL: &str = r#"
struct Size { view: vec2<f32>, surface: vec2<f32>, hud: vec2<f32>, hud_on: f32, pad: f32 }
@group(0) @binding(0) var<storage, read> px: array<u32>;
@group(0) @binding(1) var<uniform> size: Size;
@group(0) @binding(2) var<storage, read> hud_px: array<u32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn texel(x: i32, y: i32) -> vec4<f32> {
    let c = px[u32(clamp(y, 0, i32(size.view.y) - 1)) * u32(size.view.x) + u32(clamp(x, 0, i32(size.view.x) - 1))];
    return vec4<f32>(f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u), 255.0) / 255.0;
}

@fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    let q = p.xy / size.surface * size.view - 0.5;
    let f = fract(q);
    let i = vec2<i32>(floor(q));
    let a = mix(texel(i.x, i.y), texel(i.x + 1, i.y), f.x);
    let b = mix(texel(i.x, i.y + 1), texel(i.x + 1, i.y + 1), f.x);
    var out = mix(a, b, f.y);
    if (size.hud_on > 0.5 && size.hud.x >= 1.0 && size.hud.y >= 1.0) {
        let hx = u32(clamp(i32(p.x / size.surface.x * size.hud.x), 0, i32(size.hud.x) - 1));
        let hy = u32(clamp(i32(p.y / size.surface.y * size.hud.y), 0, i32(size.hud.y) - 1));
        let h = hud_px[hy * u32(size.hud.x) + hx];
        let ha = f32((h >> 24u) & 255u) / 255.0;
        if (ha > 0.0) {
            let hrgb = vec3<f32>(f32(h & 255u), f32((h >> 8u) & 255u), f32((h >> 16u) & 255u)) / 255.0;
            out = vec4<f32>(mix(out.rgb, hrgb, ha), 1.0);
        }
    }
    return out;
}
"#;

#[derive(Clone, Copy, Debug)]
pub struct Orbit {
    pub target: Vec3,
    pub yaw: f32,
    pub pitch: f32,
    pub dist: f32,
}

impl Default for Orbit {
    fn default() -> Self {
        Self {
            target: Vec3::ZERO,
            yaw: 0.0,
            pitch: 0.25,
            dist: 5.0,
        }
    }
}

impl Orbit {
    pub fn from_camera(c: &Camera) -> Self {
        let dist = c.pos.length().clamp(1.0, 50.0);
        let target = c.pos + c.fwd * dist;
        let off = c.pos - target;
        Self {
            target,
            yaw: off.x.atan2(off.z),
            pitch: (off.y / dist).clamp(-1.0, 1.0).asin(),
            dist,
        }
    }

    pub fn camera(&self, tan_half_fov: f32) -> Camera {
        let cp = self.pitch.cos();
        let pos = self.target
            + Vec3::new(self.yaw.sin() * cp, self.pitch.sin(), self.yaw.cos() * cp) * self.dist;
        Camera::look_at(pos, self.target, tan_half_fov)
    }

    pub fn orbit(&mut self, delta_yaw: f32, delta_pitch: f32) {
        self.yaw -= delta_yaw;
        self.pitch = (self.pitch + delta_pitch).clamp(-1.45, 1.45);
    }

    pub fn pan(&mut self, dx: f32, dy: f32) {
        let right = Vec3::new(self.yaw.cos(), 0.0, -self.yaw.sin());
        let k = self.dist * 0.0015;
        self.target += -right * dx * k + Vec3::Y * dy * k;
    }

    pub fn zoom(&mut self, delta: f32) {
        self.dist = (self.dist * (-delta * 0.002).exp()).clamp(0.3, 100.0);
    }

    pub fn fly(&mut self, forward: f32, right_amt: f32, up: f32, dt: f32) {
        let speed = self.dist * 0.8 * dt.max(0.0);
        let fwd = Vec3::new(-self.yaw.sin(), 0.0, -self.yaw.cos());
        let right = Vec3::new(self.yaw.cos(), 0.0, -self.yaw.sin());
        self.target += (fwd * forward + right * right_amt + Vec3::Y * up) * speed;
    }
}

struct MetalSurfaceState {
    layer_ptr: *mut c_void,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    blit: wgpu::RenderPipeline,
    blit_layout: wgpu::BindGroupLayout,
    blit_size: wgpu::Buffer,
    hud_buf: wgpu::Buffer,
    hud_cap: usize,
    hud_size: (u32, u32),
    hud_on: bool,
    blit_bg: wgpu::BindGroup,
    scale_factor: f32,
}

impl MetalSurfaceState {
    unsafe fn attach(
        g: &gpu::Gpu,
        out: &wgpu::Buffer,
        vw: u32,
        vh: u32,
        layer_ptr: *mut c_void,
        width: u32,
        height: u32,
        scale_factor: f32,
    ) -> Result<Self> {
        if layer_ptr.is_null() {
            bail!("CAMetalLayer pointer is null");
        }
        let surface = g
            .instance
            .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer_ptr))
            .map_err(|e| anyhow!("creating CAMetalLayer surface: {e}"))?;
        let caps = surface.get_capabilities(&g.adapter);
        let format = caps
            .formats
            .iter()
            .copied()
            .find(|f| !f.is_srgb())
            .or_else(|| caps.formats.first().copied())
            .ok_or_else(|| anyhow!("no supported surface texture format"))?;
        let sw = width.max(1);
        let sh = height.max(1);
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: sw,
            height: sh,
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            color_space: Default::default(),
        };
        surface.configure(&g.device, &config);

        let d = &g.device;
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("threert_ffi_blit"),
            source: wgpu::ShaderSource::Wgsl(BLIT_WGSL.into()),
        });
        let buf_entry = |binding, ty| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        };
        let blit_layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("threert_ffi_blit_layout"),
            entries: &[
                buf_entry(0, wgpu::BufferBindingType::Storage { read_only: true }),
                buf_entry(1, wgpu::BufferBindingType::Uniform),
                buf_entry(2, wgpu::BufferBindingType::Storage { read_only: true }),
            ],
        });
        let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("threert_ffi_blit_pl"),
            bind_group_layouts: &[Some(&blit_layout)],
            immediate_size: 0,
        });
        let blit = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("threert_ffi_blit_pipe"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("fs"),
                targets: &[Some(format.into())],
                compilation_options: Default::default(),
            }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let blit_size = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("threert_ffi_blit_size"),
            size: 32,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let hud_cap = ((sw as usize) * (sh as usize) * 4).max(16);
        let hud_buf = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("threert_ffi_hud"),
            size: hud_cap as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let hud_size = (sw, sh);
        write_blit_size(&g.queue, &blit_size, vw, vh, sw, sh, sw, sh, false);
        let blit_bg = make_blit_bg(d, &blit_layout, out, &blit_size, &hud_buf);

        Ok(Self {
            layer_ptr,
            surface,
            config,
            blit,
            blit_layout,
            blit_size,
            hud_buf,
            hud_cap,
            hud_size,
            hud_on: false,
            blit_bg,
            scale_factor: scale_factor.max(1.0),
        })
    }

    fn reconfigure(&mut self, core: &LiveCore, width: u32, height: u32, scale_factor: f32) {
        let sw = width.max(1);
        let sh = height.max(1);
        self.scale_factor = scale_factor.max(1.0);
        if (sw, sh) != (self.config.width, self.config.height) {
            self.config.width = sw;
            self.config.height = sh;
            self.surface.configure(&core.g.device, &self.config);
        }
        self.rebind_out(core);
    }

    fn rebind_out(&mut self, core: &LiveCore) {
        self.blit_bg = make_blit_bg(
            &core.g.device,
            &self.blit_layout,
            &core.targets.out,
            &self.blit_size,
            &self.hud_buf,
        );
        write_blit_size(
            &core.g.queue,
            &self.blit_size,
            core.w,
            core.h,
            self.config.width,
            self.config.height,
            self.hud_size.0,
            self.hud_size.1,
            self.hud_on,
        );
    }

    fn update_hud(&mut self, core: &LiveCore, hud: Option<&serde_json::Value>) {
        let Some(hud) = hud.filter(|h| hud_has_items(h)) else {
            self.hud_on = false;
            write_blit_size(
                &core.g.queue,
                &self.blit_size,
                core.w,
                core.h,
                self.config.width,
                self.config.height,
                self.hud_size.0,
                self.hud_size.1,
                false,
            );
            return;
        };
        let (hw, hh) = (self.config.width.max(1), self.config.height.max(1));
        let rgba = threert_render::canvas2d::render_hud(hw, hh, self.scale_factor, hud);
        if rgba.len() > self.hud_cap {
            let cap = rgba.len().max(16);
            self.hud_buf = core.g.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("threert_ffi_hud"),
                size: cap as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.hud_cap = cap;
            self.blit_bg = make_blit_bg(
                &core.g.device,
                &self.blit_layout,
                &core.targets.out,
                &self.blit_size,
                &self.hud_buf,
            );
        }
        core.g.queue.write_buffer(&self.hud_buf, 0, &rgba);
        self.hud_size = (hw, hh);
        self.hud_on = true;
        write_blit_size(
            &core.g.queue,
            &self.blit_size,
            core.w,
            core.h,
            self.config.width,
            self.config.height,
            hw,
            hh,
            true,
        );
    }

    fn render_and_present(&mut self, core: &mut LiveCore, spp: u32) -> Result<()> {
        use wgpu::CurrentSurfaceTexture as T;
        let tex = match self.surface.get_current_texture() {
            T::Success(t) | T::Suboptimal(t) => Some(t),
            T::Timeout | T::Occluded => None,
            T::Outdated => {
                self.surface.configure(&core.g.device, &self.config);
                None
            }
            T::Lost => {
                let surface = unsafe {
                    core.g.instance.create_surface_unsafe(
                        wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(self.layer_ptr),
                    )
                }
                .map_err(|e| anyhow!("recreating lost CAMetalLayer surface: {e}"))?;
                self.surface = surface;
                self.surface.configure(&core.g.device, &self.config);
                None
            }
            T::Validation => bail!("Metal surface validation error"),
        };

        let mut presented_tex: Option<wgpu::SurfaceTexture> = None;
        let blit = &self.blit;
        let blit_bg = &self.blit_bg;
        let mut tex_slot = tex;
        core.render_present_paced(spp, None, |e, _out, _interp| {
            if let Some(t) = tex_slot.take() {
                let view = t.texture.create_view(&Default::default());
                let mut rp = e.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("threert_ffi_blit"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(blit);
                rp.set_bind_group(0, blit_bg, &[]);
                rp.draw(0..3, 0..1);
                presented_tex = Some(t);
            }
        });
        if let Some(t) = presented_tex {
            core.g.queue.present(t);
        }
        Ok(())
    }
}

fn make_blit_bg(
    d: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    out: &wgpu::Buffer,
    size: &wgpu::Buffer,
    hud: &wgpu::Buffer,
) -> wgpu::BindGroup {
    d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("threert_ffi_blit_bg"),
        layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: out.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: size.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: hud.as_entire_binding(),
            },
        ],
    })
}

fn write_blit_size(
    q: &wgpu::Queue,
    blit_size: &wgpu::Buffer,
    vw: u32,
    vh: u32,
    sw: u32,
    sh: u32,
    hw: u32,
    hh: u32,
    hud_on: bool,
) {
    q.write_buffer(
        blit_size,
        0,
        bytemuck::cast_slice(&[
            vw as f32,
            vh as f32,
            sw as f32,
            sh as f32,
            hw as f32,
            hh as f32,
            if hud_on { 1.0 } else { 0.0 },
            0.0f32,
        ]),
    );
}

fn hud_has_items(hud: &serde_json::Value) -> bool {
    hud["items"].as_array().is_some_and(|a| !a.is_empty())
        || hud["crosshair"].is_object()
        || hud["message"]["title"]
            .as_str()
            .is_some_and(|t| !t.is_empty())
}

fn logical_view_size(width: u32, height: u32, scale_factor: f32) -> (u32, u32) {
    let s = scale_factor.max(1.0);
    let vw = ((width as f32 / s).round() as u32).max(1);
    let vh = ((height as f32 / s).round() as u32).max(1);
    (vw, vh)
}

pub struct ClientSession {
    core: Option<LiveCore>,
    game: Option<GameSession>,
    surface: Option<MetalSurfaceState>,
    pending_layer: Option<(*mut c_void, u32, u32, f32)>,
    view_size: (u32, u32),
    scale_factor: f32,
    input: Option<InputTracker>,
    home: Orbit,
    orbit: Orbit,
    tan: f32,
    spp: u32,
    fps: u32,
    last_hud: Option<serde_json::Value>,
    hud_dirty: bool,
    active_source: Option<PackageSource>,
    active_url: Option<String>,
    reload_flag: Arc<AtomicBool>,
    sse_stop: Option<Arc<AtomicBool>>,
    sse_thread: Option<JoinHandle<()>>,
    last_error: Option<CString>,
    #[cfg(feature = "audio")]
    audio: threert_render::audio::Audio,
}

impl Drop for ClientSession {
    fn drop(&mut self) {
        self.stop_sse();
    }
}

impl ClientSession {
    pub fn new() -> Self {
        Self {
            core: None,
            game: None,
            surface: None,
            pending_layer: None,
            view_size: (1280, 720),
            scale_factor: 1.0,
            input: None,
            home: Orbit::default(),
            orbit: Orbit::default(),
            tan: 0.4663,
            spp: 1,
            fps: 60,
            last_hud: None,
            hud_dirty: false,
            active_source: None,
            active_url: None,
            reload_flag: Arc::new(AtomicBool::new(false)),
            sse_stop: None,
            sse_thread: None,
            last_error: None,
            #[cfg(feature = "audio")]
            audio: threert_render::audio::Audio::new(),
        }
    }

    pub fn set_error(&mut self, msg: impl ToString) {
        let s = msg.to_string().replace('\0', " ");
        self.last_error = CString::new(s).ok();
    }

    pub fn clear_error(&mut self) {
        self.last_error = None;
    }

    pub fn last_error_cstr(&self) -> Option<&CString> {
        self.last_error.as_ref()
    }

    fn stop_sse(&mut self) {
        if let Some(stop) = self.sse_stop.take() {
            stop.store(true, Ordering::Release);
        }
        if let Some(handle) = self.sse_thread.take() {
            let _ = handle.join();
        }
        self.reload_flag.store(false, Ordering::Release);
    }

    pub fn attach_metal_layer(
        &mut self,
        layer_ptr: *mut c_void,
        width: u32,
        height: u32,
        scale_factor: f32,
    ) -> Result<()> {
        if layer_ptr.is_null() {
            bail!("CAMetalLayer pointer must not be null");
        }
        let scale = scale_factor.max(1.0);
        self.scale_factor = scale;
        let (vw, vh) = logical_view_size(width.max(1), height.max(1), scale);
        self.view_size = (vw, vh);

        if let Some(core) = self.core.as_mut() {
            if (vw, vh) != (core.w, core.h) {
                core.resize(vw, vh)?;
            }
            let state = unsafe {
                MetalSurfaceState::attach(
                    &core.g,
                    &core.targets.out,
                    core.w,
                    core.h,
                    layer_ptr,
                    width.max(1),
                    height.max(1),
                    scale,
                )?
            };
            self.surface = Some(state);
            if let (Some(surf), Some(hud)) = (self.surface.as_mut(), self.last_hud.as_ref()) {
                surf.update_hud(core, Some(hud));
            }
            self.pending_layer = None;
        } else {
            self.pending_layer = Some((layer_ptr, width.max(1), height.max(1), scale));
        }
        Ok(())
    }

    pub fn resize(&mut self, width: u32, height: u32, scale_factor: f32) -> Result<()> {
        let scale = scale_factor.max(1.0);
        self.scale_factor = scale;
        let (vw, vh) = logical_view_size(width.max(1), height.max(1), scale);
        self.view_size = (vw, vh);
        if let Some((ptr, _, _, _)) = self.pending_layer.as_mut() {
            self.pending_layer = Some((*ptr, width.max(1), height.max(1), scale));
        }
        if let Some(core) = self.core.as_mut() {
            if (vw, vh) != (core.w, core.h) {
                core.resize(vw, vh)?;
            }
            if let Some(surf) = self.surface.as_mut() {
                surf.reconfigure(core, width.max(1), height.max(1), scale);
                if let Some(hud) = self.last_hud.as_ref() {
                    surf.update_hud(core, Some(hud));
                }
            }
        }
        Ok(())
    }

    pub fn load_bundle(&mut self, js_utf8: &str, asset_root: &Path) -> Result<()> {
        self.stop_sse();
        self.active_source = None;
        self.active_url = None;
        self.load_code_internal(js_utf8, asset_root)
    }

    pub fn load_url(&mut self, url_utf8: &str) -> Result<()> {
        let source = parse_threert_url(url_utf8)?;
        let pkg = load_package(&source)?;
        self.stop_sse();
        self.active_source = Some(source);
        self.active_url = Some(url_utf8.to_string());
        self.load_code_internal(&pkg.game_js, &pkg.asset_root)?;
        if let Some(events_url) = pkg.events_url {
            let stop = Arc::new(AtomicBool::new(false));
            let handle = spawn_sse_listener(events_url, self.reload_flag.clone(), stop.clone());
            self.sse_stop = Some(stop);
            self.sse_thread = Some(handle);
        }
        Ok(())
    }

    fn load_code_internal(&mut self, js_utf8: &str, asset_root: &Path) -> Result<()> {
        set_asset_root(asset_root);
        let session = GameSession::load_code(GameCode::Bundle(js_utf8), "local")?;
        let (vw, vh) = self.view_size;
        let (mut game, mut core) = if let Some(mut existing_core) = self.core.take() {
            if (vw, vh) != (existing_core.w, existing_core.h) {
                existing_core.resize(vw, vh)?;
            }
            let g = session.open_loaded(asset_root, &mut existing_core)?;
            (g, existing_core)
        } else {
            let g = gpu::Gpu::new()?;
            let presets = threert_render::default_presets_dir();
            session.start_loaded(asset_root, g, &presets, vw, vh)?
        };

        let _ = game.host_messages(&mut core, &[launch_message_with_caps(None, &[])]);
        core.set_scale(0.0);
        core.set_display_scale(1.0);

        let pointer = game.host.pointer().map(str::to_string);
        self.input = pointer.is_some().then(InputTracker::new);

        let cam = core.scene_camera();
        self.home = Orbit::from_camera(&cam);
        self.orbit = self.home;
        self.tan = cam.tan_half_fov;
        self.last_hud = None;
        self.hud_dirty = false;

        #[cfg(feature = "audio")]
        self.audio.open(asset_root);

        if let Some(surf) = self.surface.as_mut() {
            surf.rebind_out(&core);
            surf.update_hud(&core, None);
        } else if let Some((layer_ptr, pw, ph, scale)) = self.pending_layer.take() {
            let state = unsafe {
                MetalSurfaceState::attach(
                    &core.g,
                    &core.targets.out,
                    core.w,
                    core.h,
                    layer_ptr,
                    pw,
                    ph,
                    scale,
                )?
            };
            self.surface = Some(state);
        }

        self.game = Some(game);
        self.core = Some(core);
        Ok(())
    }

    pub fn step_frame(&mut self, dt_seconds: f32) -> Result<()> {
        if self.reload_flag.swap(false, Ordering::AcqRel) {
            if let Some(source) = self.active_source.clone() {
                if let Ok(pkg) = load_package(&source) {
                    self.load_code_internal(&pkg.game_js, &pkg.asset_root)?;
                }
            }
        }
        let Some(core) = self.core.as_mut() else {
            bail!("no scene loaded");
        };
        let Some(game) = self.game.as_mut() else {
            bail!("no game session active");
        };

        let dt = if dt_seconds.is_finite() && dt_seconds > 0.0 {
            dt_seconds.clamp(1.0 / 240.0, 0.1)
        } else {
            1.0 / self.fps as f32
        };

        core.wait_for_frame_slot();
        let cam_before = core.scene_camera();
        core.advance_time(dt);

        let messages: Vec<serde_json::Value> = self
            .input
            .as_mut()
            .map(|i| i.message())
            .into_iter()
            .collect();
        if !messages.is_empty() {
            game.host_messages(core, &messages)?;
        }
        game.frame(core, dt)?;

        let posts = game.take_posts();
        let mut hud_changed = false;
        for p in &posts {
            #[cfg(feature = "audio")]
            if self.audio.post(p) {
                continue;
            }
            if p["t"] == "hud" && self.last_hud.as_ref() != Some(&p["hud"]) {
                self.last_hud = Some(p["hud"].clone());
                self.hud_dirty = true;
                hud_changed = true;
            }
        }

        if hud_changed {
            if let Some(surf) = self.surface.as_mut() {
                surf.update_hud(core, self.last_hud.as_ref());
            }
        }

        if self.input.is_none() {
            let cam_after = core.scene_camera();
            if cam_after != cam_before {
                self.home = Orbit::from_camera(&cam_after);
                self.orbit = self.home;
                self.tan = cam_after.tan_half_fov;
            }
            core.set_camera(self.orbit.camera(self.tan));
        }

        #[cfg(feature = "audio")]
        {
            let c = core.cam;
            self.audio.listener(c.pos, c.fwd, c.right);
        }

        if let Some(surf) = self.surface.as_mut() {
            surf.render_and_present(core, self.spp)?;
        } else {
            core.render_present_paced(self.spp, None, |_, _, _| {});
        }

        core.govern_resolution(self.fps);
        self.spp = frame_spp(
            None,
            self.spp,
            16,
            core.render_scale,
            core.gpu_ms,
            self.fps,
        );
        Ok(())
    }

    pub fn orbit(&mut self, delta_yaw: f32, delta_pitch: f32) {
        if self.input.is_none() {
            self.orbit.orbit(delta_yaw, delta_pitch);
        }
    }

    pub fn pan(&mut self, dx: f32, dy: f32) {
        if self.input.is_none() {
            self.orbit.pan(dx, dy);
        }
    }

    pub fn zoom(&mut self, delta: f32) {
        if let Some(i) = self.input.as_mut() {
            i.wheel(delta / 40.0);
        } else {
            self.orbit.zoom(delta);
        }
    }

    pub fn fly_input(&mut self, forward: f32, right: f32, up: f32, dt: f32) {
        if self.input.is_none() {
            self.orbit.fly(forward, right, up, dt);
        }
    }

    pub fn tap_or_click(&mut self, norm_u: f32, norm_v: f32) -> Result<()> {
        let Some(core) = self.core.as_mut() else {
            bail!("no scene loaded");
        };
        let Some(game) = self.game.as_mut() else {
            bail!("no game session active");
        };
        if let Some(i) = self.input.as_mut() {
            i.pointer(norm_u.clamp(0.0, 1.0), norm_v.clamp(0.0, 1.0));
        }
        let cam_before = core.scene_camera();
        game.click(core, norm_u.clamp(0.0, 1.0), norm_v.clamp(0.0, 1.0))?;
        let cam_after = core.scene_camera();
        if cam_after != cam_before {
            self.home = Orbit::from_camera(&cam_after);
            self.orbit = self.home;
            self.tan = cam_after.tan_half_fov;
        }
        Ok(())
    }

    pub fn send_key(&mut self, key: &str, pressed: bool) {
        if let Some(i) = self.input.as_mut() {
            i.key(key, key, pressed);
        }
        if !pressed {
            return;
        }
        if let (Some(core), Some(game)) = (self.core.as_mut(), self.game.as_mut()) {
            if let Some(handler) = game.host.handler_for_key(key) {
                let cam_before = core.scene_camera();
                if game.event(core, &handler, serde_json::json!({})).is_ok() {
                    let cam_after = core.scene_camera();
                    if cam_after != cam_before {
                        self.home = Orbit::from_camera(&cam_after);
                        self.orbit = self.home;
                        self.tan = cam_after.tan_half_fov;
                    }
                }
                return;
            }
        }
        if self.input.is_none() && key == "R" {
            self.orbit = self.home;
        }
    }

    pub fn send_event(&mut self, event_name: &str, payload_json: &str) -> Result<()> {
        let Some(core) = self.core.as_mut() else {
            bail!("no scene loaded");
        };
        let Some(game) = self.game.as_mut() else {
            bail!("no game session active");
        };
        let payload: serde_json::Value = if payload_json.trim().is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(payload_json)?
        };
        let cam_before = core.scene_camera();
        game.event(core, event_name, payload)?;
        let cam_after = core.scene_camera();
        if cam_after != cam_before {
            self.home = Orbit::from_camera(&cam_after);
            self.orbit = self.home;
            self.tan = cam_after.tan_half_fov;
        }
        Ok(())
    }

    pub fn poll_hud_json(&mut self) -> Option<String> {
        if !self.hud_dirty {
            return None;
        }
        self.hud_dirty = false;
        self.last_hud.as_ref().map(|v| v.to_string())
    }

    pub fn state_json(&self) -> String {
        let (meta, game_state, pointer) = match (self.core.as_ref(), self.game.as_ref()) {
            (Some(core), Some(game)) => {
                let st = game.host.state().ok().map(|(v, _)| v);
                let ptr = game.host.pointer().map(str::to_string);
                (Some(core.meta()), st, ptr)
            }
            _ => (None, None, None),
        };
        serde_json::json!({
            "loaded": self.core.is_some() && self.game.is_some(),
            "url": self.active_url,
            "width": self.view_size.0,
            "height": self.view_size.1,
            "scaleFactor": self.scale_factor,
            "spp": self.spp,
            "pointer": pointer,
            "meta": meta,
            "state": game_state,
        })
        .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orbit_camera_round_trip_and_controls_are_finite() {
        let cam = Camera::look_at(Vec3::new(0.0, 2.0, 6.0), Vec3::ZERO, 0.45);
        let mut orbit = Orbit::from_camera(&cam);
        orbit.orbit(0.25, -0.1);
        orbit.pan(10.0, -5.0);
        orbit.zoom(120.0);
        orbit.fly(1.0, 0.5, 0.0, 0.016);
        let out = orbit.camera(0.45);
        assert!(out.pos.is_finite());
        assert!(out.fwd.is_finite());
        assert!(out.up.is_finite());
    }
}

