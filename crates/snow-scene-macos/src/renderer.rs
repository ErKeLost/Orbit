//! Metal 渲染器：把核心生成的三角形列表原样画到 `CAMetalLayer` 上。
//!
//! 一条管线、一个顶点缓冲、一次 draw call。片元着色器逐行对应 [`snow_scene_core::frame::shade`]，
//! [`crate::metal_parity`] 测试会用离屏渲染证明两条路径画出来的是同一张图。

use std::ptr::{self, NonNull};

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_core_graphics::CGColorSpace;
use objc2_foundation::NSString;
use objc2_metal::{
    MTLBlendFactor, MTLBuffer, MTLCommandBuffer, MTLCommandEncoder, MTLCommandQueue, MTLDevice,
    MTLLibrary, MTLLoadAction, MTLOrigin, MTLPixelFormat, MTLPrimitiveType, MTLRegion,
    MTLRenderCommandEncoder, MTLRenderPassDescriptor, MTLRenderPipelineDescriptor,
    MTLRenderPipelineState, MTLResourceOptions, MTLSize, MTLStorageMode, MTLStoreAction,
    MTLTexture, MTLTextureDescriptor, MTLTextureType, MTLTextureUsage,
};
use objc2_quartz_core::{CAMetalDrawable, CAMetalLayer};
use snow_scene_core::frame::Vertex;

const SHADER: &str = r#"
#include <metal_stdlib>
using namespace metal;

// 与 Rust 侧 `Vertex` 一一对应：20 个 f32，共 80 字节。
// 必须用 packed 类型：Metal 的 float2 默认按 8 字节对齐，会把结构体撑到 88 字节。
struct V {
    packed_float2 pos;
    float kind;
    packed_float2 c;
    packed_float2 h;
    packed_float2 a;
    packed_float2 b;
    packed_float2 rr;
    packed_float2 cs;
    packed_float4 color;
    float px;
};

// 同样用 packed：与 Rust 侧 16 字节的 `Uniforms` 严格对齐（float2 会把它撑到 24 字节）。
struct Uniforms {
    float time;
    packed_float2 viewport;
    float pad;
};

struct VOut {
    float4 pos [[position]];
    float kind;
    float2 c;
    float2 h;
    float2 a;
    float2 b;
    float2 rr;
    float2 cs;
    float4 color;
    float px;
};

vertex VOut snow_vs(uint vid [[vertex_id]], const device V *v [[buffer(0)]], constant Uniforms &u [[buffer(1)]]) {
    V in = v[vid];
    VOut out;
    float2 pos = float2(in.pos);
    float2 viewport = float2(u.viewport);
    out.pos = float4(pos.x / viewport.x * 2.0 - 1.0, 1.0 - pos.y / viewport.y * 2.0, 0.0, 1.0);
    out.kind = in.kind;
    out.c = float2(in.c);
    out.h = float2(in.h);
    out.a = float2(in.a);
    out.b = float2(in.b);
    out.rr = float2(in.rr);
    out.cs = float2(in.cs);
    out.color = float4(in.color);
    out.px = in.px;
    return out;
}

static inline float sdSegment(float2 p, float2 a, float2 b, float r0, float r1) {
    float2 pa = p - a;
    float2 ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
    float2 d = pa - ba * h;
    return length(d) - (r0 + (r1 - r0) * h);
}

static inline uint hash2(int ix, int iy) {
    uint h = uint(ix) * 73856093u ^ uint(iy) * 19349663u;
    return h * 2654435761u & 0xFFFFu;
}

static inline float sdTriangle(float x, float y, float hw, float hh) {
    const float2 pts[3] = {float2(0.0, -hh), float2(-hw, hh), float2(hw, hh)};
    bool inside = true;
    float d = 1e9;
    for (int i = 0; i < 3; i++) {
        float2 a = pts[i];
        float2 b = pts[(i + 1) % 3];
        d = min(d, sdSegment(float2(x, y), a, b, 0.0, 0.0));
        float cross = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        inside = inside && (cross <= 0.0);
    }
    return inside ? -d : d;
}

static inline float sdCrystal(float x, float y, float radius, float th) {
    float d = 1e9;
    for (int k = 0; k < 6; k++) {
        float ang = float(k) * (M_PI_F / 3.0);
        float ux = cos(ang);
        float uy = sin(ang);
        d = min(d, sdSegment(float2(x, y), float2(0.0, 0.0), float2(radius * ux, radius * uy), th, th * 0.35));
        const float bases[2] = {0.42, 0.68};
        const float lens[2] = {0.21, 0.16};
        for (int j = 0; j < 2; j++) {
            float bx = radius * bases[j] * ux;
            float by = radius * bases[j] * uy;
            for (int s = -1; s <= 1; s += 2) {
                float a2 = ang + float(s) * 1.012;
                float c2 = cos(a2);
                float s2 = sin(a2);
                d = min(d, sdSegment(float2(x, y), float2(bx, by), float2(bx + radius * lens[j] * c2, by + radius * lens[j] * s2), th * 0.6, th * 0.2));
            }
        }
    }
    return d;
}

fragment float4 snow_fs(VOut in [[stage_in]], constant Uniforms &u [[buffer(1)]]) {
    float sx = in.pos.x;
    float sy = in.pos.y;
    int kind = int(round(in.kind));
    float4 col = in.color;
    float cov;
    if (kind <= 1) {
        float soft_top = in.h.x > 0.5;
        float c_top = soft_top ? clamp(sy + 0.5 - in.c.x, 0.0, 1.0) : 1.0;
        float c_bottom = clamp(in.c.y - (sy - 0.5), 0.0, 1.0);
        cov = max(c_top + c_bottom - 1.0, 0.0);
        if (kind == 1 && cov > 0.0) {
            int ix = int(floor(sx / (in.px * 3.0)));
            int iy = int(floor(sy / (in.px * 3.0)));
            uint hh = hash2(ix, iy);
            if (hh > 65300u) {
                float tw = 0.5 + 0.5 * sin(u.time * 2.6 + float(hh) * 0.37);
                float boost = 0.85 * tw;
                float3 base = in.color.rgb / max(in.color.a, 1e-6);
                col.rgb += (1.0 - base) * in.color.a * boost;
            }
        }
    } else {
        float inv = 1.0 / in.px;
        float2 pt = float2(sx, sy) * inv;
        float2 q = pt - in.c;
        float x = q.x * in.cs.x + q.y * in.cs.y;
        float y = -q.x * in.cs.y + q.y * in.cs.x;
        float d;
        switch (kind) {
            case 10: {
                float ex = max(in.h.x, 1e-3);
                float ey = max(in.h.y, 1e-3);
                d = (length(float2(x / ex, y / ey)) - 1.0) * min(in.h.x, in.h.y);
                cov = clamp(0.5 - d * in.px, 0.0, 1.0);
                break;
            }
            case 11: {
                float2 qq = fabs(float2(x, y)) - (in.h - in.rr.x);
                float2 o = max(qq, 0.0);
                d = length(o) + min(max(qq.x, qq.y), 0.0) - in.rr.x;
                cov = clamp(0.5 - d * in.px, 0.0, 1.0);
                break;
            }
            case 12: {
                d = sdSegment(pt, in.a, in.b, in.rr.x, in.rr.y);
                cov = clamp(0.5 - d * in.px, 0.0, 1.0);
                break;
            }
            case 13: {
                d = sdTriangle(x, y, in.h.x, in.h.y);
                cov = clamp(0.5 - d * in.px, 0.0, 1.0);
                break;
            }
            case 14: {
                float len = in.rr.x;
                float t = in.h.y;
                float norm = sqrt(1.0 + t * t);
                float s1 = -x;
                float s2 = (fabs(y) - x * t) / norm;
                float s3 = x - len;
                d = max(max(s1, s2), s3);
                float uu = clamp(x / max(len, 1e-3), 0.0, 1.0);
                float fade = (1.0 - uu) * (1.0 - uu) * sqrt(1.0 - uu);
                cov = clamp(0.5 - d * in.px, 0.0, 1.0) * fade;
                break;
            }
            case 15: {
                d = sdCrystal(x, y, in.h.x, in.rr.x);
                cov = clamp(0.5 - d * in.px, 0.0, 1.0);
                break;
            }
            case 16: {
                float t = length(float2(x, y)) / max(in.h.x, 1e-3);
                cov = min(exp(-2.2 * t * t), 1.0);
                break;
            }
            default:
                cov = 0.0;
        }
    }
    return col * cov;
}
"#;

#[repr(C)]
struct Uniforms {
    time: f32,
    viewport: [f32; 2],
    pad: f32,
}

const CLEAR: objc2_metal::MTLClearColor = objc2_metal::MTLClearColor {
    red: 0.0,
    green: 0.0,
    blue: 0.0,
    alpha: 0.0,
};

/// 三套顶点缓冲轮转：GPU 还在用上一两帧时 CPU 可以继续写第三套。
const BUFFER_COUNT: usize = 3;
const INITIAL_CAPACITY: usize = 1 << 15;

pub struct MetalRenderer {
    device: Retained<ProtocolObject<dyn MTLDevice>>,
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    pipeline: Retained<ProtocolObject<dyn MTLRenderPipelineState>>,
    buffers: Vec<Retained<ProtocolObject<dyn MTLBuffer>>>,
    /// 每个缓冲上一次提交的命令缓冲，复用前等它完成。
    pending: Vec<Option<Retained<ProtocolObject<dyn MTLCommandBuffer>>>>,
    capacity: usize,
    slot: usize,
    frames: u64,
    last_error: Option<String>,
}

impl MetalRenderer {
    pub fn new() -> Result<Self, String> {
        let device = objc2_metal::MTLCreateSystemDefaultDevice()
            .ok_or_else(|| "没有可用的 Metal 设备".to_string())?;
        let queue = device
            .newCommandQueue()
            .ok_or_else(|| "无法创建 Metal 命令队列".to_string())?;
        let source = NSString::from_str(SHADER);
        let library = device
            .newLibraryWithSource_options_error(&source, None)
            .map_err(|e| format!("编译雪景着色器失败：{}", e.localizedDescription()))?;
        let vs = library
            .newFunctionWithName(&NSString::from_str("snow_vs"))
            .ok_or_else(|| "着色器缺少 snow_vs".to_string())?;
        let fs = library
            .newFunctionWithName(&NSString::from_str("snow_fs"))
            .ok_or_else(|| "着色器缺少 snow_fs".to_string())?;
        let desc = MTLRenderPipelineDescriptor::new();
        desc.setVertexFunction(Some(&vs));
        desc.setFragmentFunction(Some(&fs));
        let attachment = unsafe { desc.colorAttachments().objectAtIndexedSubscript(0) };
        // 颜色按 sRGB 分量直接写入：用非 sRGB 的像素格式，图层色彩空间设成 sRGB，
        // 合成器原样显示——与软件光栅器、与所有 2D 界面的合成方式一致。
        attachment.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        attachment.setBlendingEnabled(true);
        // 预乘 alpha 的 over 合成。
        attachment.setSourceRGBBlendFactor(MTLBlendFactor::One);
        attachment.setDestinationRGBBlendFactor(MTLBlendFactor::OneMinusSourceAlpha);
        attachment.setSourceAlphaBlendFactor(MTLBlendFactor::One);
        attachment.setDestinationAlphaBlendFactor(MTLBlendFactor::OneMinusSourceAlpha);
        let pipeline = device
            .newRenderPipelineStateWithDescriptor_error(&desc)
            .map_err(|e| format!("创建雪景渲染管线失败：{}", e.localizedDescription()))?;
        let mut me = MetalRenderer {
            device,
            queue,
            pipeline,
            buffers: Vec::new(),
            pending: Vec::new(),
            capacity: 0,
            slot: 0,
            frames: 0,
            last_error: None,
        };
        me.grow(INITIAL_CAPACITY);
        Ok(me)
    }

    /// 上一帧的命令缓冲有没有出错（诊断用）。
    pub fn last_error(&self) -> Option<String> {
        self.last_error.clone()
    }

    fn inspect(&mut self, cb: &ProtocolObject<dyn MTLCommandBuffer>) {
        if let Some(e) = cb.error() {
            let msg = e.localizedDescription().to_string();
            if self.last_error.as_deref() != Some(msg.as_str()) {
                eprintln!("snow-scene metal error: {msg}");
            }
            self.last_error = Some(msg);
        }
    }

    pub fn frames_drawn(&self) -> u64 {
        self.frames
    }

    fn grow(&mut self, capacity: usize) {
        let bytes = capacity * std::mem::size_of::<Vertex>();
        for _ in 0..BUFFER_COUNT {
            let buffer = self
                .device
                .newBufferWithLength_options(bytes, MTLResourceOptions::StorageModeShared)
                .ok_or_else(|| format!("无法分配 {bytes} 字节的顶点缓冲"))
                .expect("allocate vertex buffer");
            self.buffers.push(buffer);
            self.pending.push(None);
        }
        self.capacity = capacity;
        self.slot = 0;
    }

    fn ensure_capacity(&mut self, verts: usize) {
        if verts > self.capacity {
            // 等所有在飞的帧画完再换缓冲。
            for pending in self.pending.iter_mut() {
                if let Some(cb) = pending.take() {
                    cb.waitUntilCompleted();
                }
            }
            self.buffers.clear();
            self.pending.clear();
            self.grow((verts * 2).max(INITIAL_CAPACITY));
        }
    }

    fn upload(&mut self, verts: &[Vertex]) -> usize {
        self.ensure_capacity(verts.len());
        let slot = self.slot;
        if let Some(cb) = self.pending[slot].take() {
            cb.waitUntilCompleted();
            self.inspect(&cb);
        }
        let buffer = &self.buffers[slot];
        let bytes = std::mem::size_of_val(verts);
        unsafe {
            ptr::copy_nonoverlapping(
                verts.as_ptr().cast::<u8>(),
                buffer.contents().as_ptr().cast::<u8>(),
                bytes,
            );
        }
        slot
    }

    fn uniforms(&self, time: f32, width: f32, height: f32) -> Uniforms {
        Uniforms {
            time,
            viewport: [width, height],
            pad: 0.0,
        }
    }

    unsafe fn encode(
        &self,
        encoder: &ProtocolObject<dyn MTLRenderCommandEncoder>,
        slot: usize,
        count: usize,
        uniforms: &Uniforms,
    ) {
        encoder.setRenderPipelineState(&self.pipeline);
        encoder.setVertexBuffer_offset_atIndex(Some(&self.buffers[slot]), 0, 0);
        let len = std::mem::size_of::<Uniforms>() as usize;
        encoder.setVertexBytes_length_atIndex(NonNull::from(uniforms).cast(), len, 1);
        encoder.setFragmentBytes_length_atIndex(NonNull::from(uniforms).cast(), len, 1);
        encoder.drawPrimitives_vertexStart_vertexCount(MTLPrimitiveType::Triangle, 0, count);
        encoder.endEncoding();
    }

    /// 画一帧到屏幕图层。拿不到 drawable（图层不可见或被节流）时返回 false。
    pub fn draw(
        &mut self,
        layer: &CAMetalLayer,
        verts: &[Vertex],
        time: f32,
    ) -> Option<std::time::Duration> {
        let started = std::time::Instant::now();
        let drawable = layer.nextDrawable()?;
        let size = layer.drawableSize();
        let (w, h) = (size.width as f32, size.height as f32);
        if w < 1.0 || h < 1.0 || verts.is_empty() {
            return None;
        }
        let count = verts.len() / 3 * 3;
        let slot = self.upload(&verts[..count]);
        let pass = MTLRenderPassDescriptor::renderPassDescriptor();
        let attachment = unsafe { pass.colorAttachments().objectAtIndexedSubscript(0) };
        attachment.setTexture(Some(&drawable.texture()));
        attachment.setLoadAction(MTLLoadAction::Clear);
        attachment.setStoreAction(MTLStoreAction::Store);
        attachment.setClearColor(CLEAR);
        let command = self.queue.commandBuffer()?;
        let uniforms = self.uniforms(time, w, h);
        if let Some(encoder) = command.renderCommandEncoderWithDescriptor(&pass) {
            unsafe { self.encode(&encoder, slot, count, &uniforms) };
        }
        command.presentDrawable(drawable.as_ref());
        command.commit();
        self.pending[slot] = Some(command);
        self.slot = (slot + 1) % BUFFER_COUNT;
        self.frames += 1;
        Some(started.elapsed())
    }

    /// 离屏渲染同样的三角形列表，读回预乘 alpha 的 BGRA8 像素（每行 `width * 4` 字节）。
    pub fn render_offscreen(
        &mut self,
        verts: &[Vertex],
        width: usize,
        height: usize,
        time: f32,
    ) -> Result<Vec<u8>, String> {
        let desc = MTLTextureDescriptor::new();
        desc.setTextureType(MTLTextureType::Type2D);
        desc.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        unsafe {
            desc.setWidth(width);
            desc.setHeight(height);
        }
        desc.setStorageMode(MTLStorageMode::Shared);
        desc.setUsage(MTLTextureUsage::RenderTarget);
        let texture = self
            .device
            .newTextureWithDescriptor(&desc)
            .ok_or_else(|| "无法创建离屏纹理".to_string())?;
        let count = verts.len() / 3 * 3;
        let slot = self.upload(&verts[..count]);
        let pass = MTLRenderPassDescriptor::renderPassDescriptor();
        let attachment = unsafe { pass.colorAttachments().objectAtIndexedSubscript(0) };
        attachment.setTexture(Some(&texture));
        attachment.setLoadAction(MTLLoadAction::Clear);
        attachment.setStoreAction(MTLStoreAction::Store);
        attachment.setClearColor(CLEAR);
        let command = self
            .queue
            .commandBuffer()
            .ok_or_else(|| "无法创建命令缓冲".to_string())?;
        let uniforms = self.uniforms(time, width as f32, height as f32);
        if count > 0 {
            if let Some(encoder) = command.renderCommandEncoderWithDescriptor(&pass) {
                unsafe { self.encode(&encoder, slot, count, &uniforms) };
            }
        }
        command.commit();
        command.waitUntilCompleted();
        self.pending[slot] = None;
        let bytes_per_row = width * 4;
        let mut out = vec![0u8; bytes_per_row * height];
        let region = MTLRegion {
            origin: MTLOrigin { x: 0, y: 0, z: 0 },
            size: MTLSize {
                width,
                height,
                depth: 1,
            },
        };
        unsafe {
            texture.getBytes_bytesPerRow_fromRegion_mipmapLevel(
                NonNull::from(out.as_mut_slice()).cast(),
                bytes_per_row,
                region,
                0,
            );
        }
        Ok(out)
    }

    /// Metal 设备句柄。`MTLDevice` 本身线程安全，但 objc2 没替我们声明 `Send`。
    pub fn device(&self) -> DeviceHandle {
        DeviceHandle(self.device.clone())
    }

    /// 给一块显示器新建图层。**必须在主线程调用**：图层会把内部呈现调度挂到创建它的那条线程的
    /// run loop 上，在没有 run loop 的工作线程上创建，画面永远呈现不出来（命令缓冲却都成功）。
    pub fn make_layer(device: &ProtocolObject<dyn MTLDevice>) -> Retained<CAMetalLayer> {
        let layer = CAMetalLayer::new();
        layer.setDevice(Some(device));
        layer.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        layer.setOpaque(false);
        layer.setFramebufferOnly(true);
        layer.setDisplaySyncEnabled(true);
        // 三张在飞的 drawable：第一张显示完就能给第三帧之后复用，60fps 才不会被垂直同步拖成 30。
        layer.setMaximumDrawableCount(3);
        let name = unsafe { objc2_core_graphics::kCGColorSpaceSRGB };
        if let Some(space) = CGColorSpace::with_name(Some(name)) {
            layer.setColorspace(Some(&space));
        }
        layer
    }
}

/// 可跨线程传递的 Metal 设备。
pub struct DeviceHandle(pub Retained<ProtocolObject<dyn MTLDevice>>);

unsafe impl Send for DeviceHandle {}
unsafe impl Sync for DeviceHandle {}

/// 把离屏读回的预乘 BGRA 合成到不透明底色上，得到直通 alpha 的 RGBA8（与软件光栅器同一表示）。
pub fn composite_over(background: [u8; 4], bgra_premultiplied: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bgra_premultiplied.len());
    for px in bgra_premultiplied.as_chunks::<4>().0 {
        let a = px[3] as u32;
        let inv = 255 - a;
        let mix = |fg: u8, bg: u8| ((fg as u32 + (bg as u32 * inv + 127) / 255).min(255)) as u8;
        out.extend_from_slice(&[
            mix(px[2], background[0]),
            mix(px[1], background[1]),
            mix(px[0], background[2]),
            255,
        ]);
    }
    out
}
